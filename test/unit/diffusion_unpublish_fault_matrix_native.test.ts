/**
 * UNPUBLISH FAILS CLOSED — the fault-injection matrix (ruling D7, RC deep audit
 * 2026-11-29: RCX-055, RCX-062, RCX-065, RCX-200).
 *
 * D7: an unpublish that cannot PROVE removal stays PENDING and is retried; it
 * never reports success. A dd1758 row flips to 'unpublished' only through
 * settlePendingRow, and only after every proof held:
 *
 *   P1  the matrix verdict says the record no longer belongs in the public tier
 *       (absent / unpublishable) — a record restored or re-flagged publishable is
 *       SUPERSEDED, never unpublished (RCX-055); a verdict that cannot be read
 *       touches nothing;
 *   P2  the row's element still addresses the section — an empty target set is
 *       TERMINAL (reported), never rotated forever (RCX-200);
 *   P3  every addressed target confirmed — a DENIED database (errno 1044) proves
 *       nothing about what is published there and stays pending (RCX-062);
 *   P4  the verdict is RE-ASKED under the delete-door lock, right before the
 *       removal (W7 review #13): publishable again by then → nothing removed,
 *       superseded; and it still holds AFTER the removal (restored mid-run →
 *       superseded).
 *
 * And the RUNNER's unpublish (removeRecords) that could not withdraw the media
 * markers (RCX-065) — or whose row DELETE threw once a statement may have
 * committed (RCY-244: markers still withdrawn) — is a run error AND durable
 * dd1758 debt, never a log line nor a bare throw.
 *
 * Every leg injects ONE failure and asserts the row is not flipped. Situations:
 * the `zzd` diffusion fixture on the SUITE database, a private dd1758 seam
 * table, the lane's suite MariaDB, a temp marker store. Writes swept.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { compileElementPlan } from '../../src/diffusion/plan/compile.ts';
import { buildVirtualDiffusionTree } from '../../src/diffusion/plan/virtual_tree.ts';
import { removeOrLedgerDebt } from '../../src/diffusion/runner.ts';
import {
	closeAllTargetPools,
	getTargetPool,
	type MariadbErrorLike,
} from '../../src/diffusion/targets/mariadb/db.ts';
import { executeSqlDeleteTargets } from '../../src/diffusion/targets/mariadb/delete_record.ts';
import { overrideMediaIndexBaseForTests } from '../../src/diffusion/targets/mediastore/media_index.ts';
import { mariadbSqlWriter } from '../../src/diffusion/writers/mariadb_sql.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import {
	countZzdOntology,
	dropZzdOntology,
	SQL_ELEMENT_ONE,
	SQL_PANELS,
	SQL_SECTION,
	seedZzdOntology,
	zzdTargetDatabases,
} from '../helpers/zzd_diffusion_fixture.ts';

const SCRATCH_ACTIVITY_TABLE = 'dedalo_ts_test_w7_fault';
const PRELOAD_ACTIVITY_TABLE = process.env.DIFFUSION_ACTIVITY_TABLE;
process.env.DIFFUSION_ACTIVITY_TABLE = SCRATCH_ACTIVITY_TABLE;

import {
	countPendingDiffusion,
	DECIDED_BY_RUNNER,
	DIFFUSION_ACTION,
	ensureDiffusionActivityTable,
	logDiffusionActivity,
	REPUBLISHED_REASON,
	RETRY_STAMP_KEY,
	registerNativeDiffusionSqlDelete,
	resetNativeDiffusionSqlDeleteForTests,
	retryPendingDiffusion,
	type SettleProbes,
	settlePendingRowForTests,
	supersedeOwedUnpublishesOnPublish,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { getSectionDiffusionTargets } from '../../src/core/diffusion_bridge/diffusion_map.ts';
import type { MatrixVerdict } from '../../src/core/diffusion_bridge/record_verdict.ts';

const TABLE = 'matrix_test';
/** The publication component of test3 (its YES locator makes a record publishable). */
const PUBLICATION_TIPO = 'test92';
/**
 * Ids of DELETED records, derived at runtime (W7 review #20 — no id band: a real
 * section may hold any id). beforeAll creates a record in SQL_SECTION and deletes
 * it, once per id: the allocator never hands an id out twice, so no later leg's
 * record can take it.
 */
const deletedIds: number[] = [];
let ABSENT_ID = 0;
/** A database name the suite user holds NO grant on: the server answers errno 1044. */
const UNGRANTED_DB = 'zzd_w7_never_granted';

const scratchRecords: number[] = [];

interface LedgerRow {
	section_id: number;
	action: number | null;
	misc: Record<string, unknown> | string | null;
}

async function ledgerRow(
	rowId: number,
): Promise<{ action: number | null; stamp: Record<string, unknown> }> {
	const rows = (await sql.unsafe(
		`SELECT section_id, (relation->'dd1767'->0->>'diffusion_action')::int AS action, misc
		 FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758' AND section_id = $1`,
		[rowId],
	)) as LedgerRow[];
	const row = rows[0];
	if (row === undefined) throw new Error(`ledger row ${rowId} vanished`);
	const misc = (typeof row.misc === 'string' ? JSON.parse(row.misc) : row.misc) ?? {};
	return { action: row.action, stamp: (misc[RETRY_STAMP_KEY] as Record<string, unknown>) ?? {} };
}

/** One pending row for (SQL_SECTION, id) addressed to element zzd1. */
async function pendingRow(
	sectionId: number,
	decidedBy?: typeof DECIDED_BY_RUNNER,
): Promise<{
	section_id: number;
	target_section: string;
	target_id: string;
	element_section: string;
	element_id: string;
}> {
	const rowId = await logDiffusionActivity({
		sectionTipo: SQL_SECTION,
		sectionId,
		elementTipo: SQL_ELEMENT_ONE,
		action: DIFFUSION_ACTION.unpublishPending,
		decidedBy,
	});
	return {
		section_id: rowId,
		target_section: SQL_SECTION,
		target_id: String(sectionId),
		// The dd1766 locator halves of SQL_ELEMENT_ONE (`<tld>1` → `<tld>0` / `1`).
		element_section: SQL_ELEMENT_ONE.replace(/[0-9]+$/, '0'),
		element_id: SQL_ELEMENT_ONE.replace(/^[a-z]+/, ''),
	};
}

/** An executor that records its calls and answers with `answer`. */
function executor(answer: 'confirm' | 'deny') {
	const calls: unknown[] = [];
	registerNativeDiffusionSqlDelete(async (targets) => {
		calls.push(targets);
		return answer === 'confirm'
			? {
					deleted: targets.map((target) => `${target.database_name}|${target.table_name}`),
					errors: [],
				}
			: { deleted: [], errors: targets.map((t) => `${t.database_name}|${t.table_name}: 1044`) };
	});
	return calls;
}

function verdictProbe(...answers: (MatrixVerdict | Error)[]): SettleProbes['verdicts'] {
	let call = 0;
	return async (_sectionTipo, ids) => {
		const answer = answers[Math.min(call++, answers.length - 1)] as MatrixVerdict | Error;
		if (answer instanceof Error) throw answer;
		return new Map(ids.map((id) => [id, answer]));
	};
}

const REAL_TARGETS: SettleProbes['targets'] = getSectionDiffusionTargets;

describe.if(DB_READY)('unpublish fails closed — the fault-injection matrix (D7)', () => {
	let quiet: ReturnType<typeof spyOn>[] = [];

	beforeAll(async () => {
		await requireSuiteMariadb(import.meta.path, zzdTargetDatabases());
		await ensureDiffusionScratchTables();
		const { preCount } = await seedZzdOntology();
		expect(preCount).toBe(0);
		// W7 review #16: a run that died before afterAll leaves pending rows the first
		// drain would execute — sweep, then PROVE the ledger empty before any leg.
		await ensureDiffusionActivityTable();
		await sql.unsafe(`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'`);
		const residue = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'`,
		)) as { n: number }[];
		expect(residue[0]?.n).toBe(0);
		for (let index = 0; index < 5; index++) {
			const id = await insertMatrixRecordWithCounter(TABLE, SQL_SECTION, {
				data: { label: 'w7 fault matrix: a record that will be deleted' },
			});
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				SQL_SECTION,
				id,
			]);
			deletedIds.push(id);
		}
		ABSENT_ID = deletedIds[0] as number;
	}, 120_000);

	afterEach(() => {
		resetNativeDiffusionSqlDeleteForTests();
		for (const spy of quiet.splice(0)) spy.mockRestore();
	});

	afterAll(async () => {
		resetNativeDiffusionSqlDeleteForTests();
		await sql.unsafe(`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'`);
		for (const id of scratchRecords.splice(0)) {
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				SQL_SECTION,
				id,
			]);
		}
		await closeAllTargetPools();
		await dropZzdOntology();
		expect(await countZzdOntology()).toBe(0);
		await sql.unsafe(`DROP TABLE IF EXISTS "${SCRATCH_ACTIVITY_TABLE}"`);
		await sql.unsafe(`DROP SEQUENCE IF EXISTS "${SCRATCH_ACTIVITY_TABLE}_section_id_seq"`);
		if (PRELOAD_ACTIVITY_TABLE === undefined) delete process.env.DIFFUSION_ACTIVITY_TABLE;
		else process.env.DIFFUSION_ACTIVITY_TABLE = PRELOAD_ACTIVITY_TABLE;
	}, 120_000);

	function silence(): void {
		quiet = [
			spyOn(console, 'error').mockImplementation(() => {}),
			spyOn(console, 'warn').mockImplementation(() => {}),
		];
	}

	// --------------------------------------------------------------- P1

	test('P1 REAL DOOR: a deleted record brought back publishable is SUPERSEDED — nothing removed, never "unpublished", off the queue', async () => {
		const sectionId = await insertMatrixRecordWithCounter(TABLE, SQL_SECTION, {
			relation: {
				[PUBLICATION_TIPO]: [
					{
						type: 'dd151',
						section_id: '1',
						section_tipo: 'dd64',
						from_component_tipo: PUBLICATION_TIPO,
					},
				],
			},
		});
		scratchRecords.push(sectionId);
		const row = await pendingRow(sectionId);
		const calls = executor('confirm');
		const before = await countPendingDiffusion();
		const drained = await retryPendingDiffusion(1000);
		expect(drained.retried).toBeGreaterThanOrEqual(1);
		expect(calls, 'the drain DELETEd the public row of a live, publishable record').toEqual([]);
		const after = await ledgerRow(row.section_id);
		expect(after.action).toBe(DIFFUSION_ACTION.unpublishPending); // never 'unpublished'
		expect(String(after.stamp.superseded)).toContain('publishable again');
		expect(await countPendingDiffusion()).toBe(before - 1);
	});

	test('P1 REAL DOOR: the same record restored but NOT publishable still owes its unpublish', async () => {
		const sectionId = await insertMatrixRecordWithCounter(TABLE, SQL_SECTION, {
			data: { label: 'w7 fault matrix: unflagged' },
		});
		scratchRecords.push(sectionId);
		const row = await pendingRow(sectionId);
		const calls = executor('confirm');
		await retryPendingDiffusion(1000);
		expect(calls.length).toBe(1);
		expect((await ledgerRow(row.section_id)).action).toBe(DIFFUSION_ACTION.unpublished);
	});

	test("P1 RUNNER'S DEBT: a record the matrix flags publishable does NOT supersede the runner's own pending row — the withdrawal completes", async () => {
		// The runner unpublished it for a reason the flag cannot see (a table-level
		// is_publishable:false, a gate that failed closed): its rows are gone, only
		// the withdrawal is owed — a 'publishable' verdict must not drop that debt.
		const sectionId = await insertMatrixRecordWithCounter(TABLE, SQL_SECTION, {
			relation: {
				[PUBLICATION_TIPO]: [
					{
						type: 'dd151',
						section_id: '1',
						section_tipo: 'dd64',
						from_component_tipo: PUBLICATION_TIPO,
					},
				],
			},
		});
		scratchRecords.push(sectionId);
		const row = await pendingRow(sectionId, DECIDED_BY_RUNNER);
		const calls = executor('confirm');
		await retryPendingDiffusion(1000);
		expect(calls.length).toBe(1);
		const after = await ledgerRow(row.section_id);
		expect(after.action).toBe(DIFFUSION_ACTION.unpublished);
		expect(after.stamp.superseded).toBeUndefined();
	});

	test("RUNNER: removeOrLedgerDebt's rows are the runner's own debt (decided_by)", async () => {
		const errorLines: string[] = [];
		const sectionId = deletedIds[3] as number; // the session deletes nothing: only the ledger row is read
		await removeOrLedgerDebt(
			{
				removeRecords: async () => ({
					written: 0,
					deleted: 1,
					unconfirmed: { sectionIds: [sectionId], reason: 'planted' },
				}),
			},
			{ sectionTipo: SQL_SECTION } as Parameters<typeof removeOrLedgerDebt>[1],
			[sectionId],
			{ elementTipo: SQL_ELEMENT_ONE, userId: 77, errorLines },
		);
		const rows = (await sql.unsafe(
			`SELECT misc->>'dd1758_decided_by' AS decided_by FROM "${SCRATCH_ACTIVITY_TABLE}"
			 WHERE section_tipo = 'dd1758' AND relation->'dd1763'->0->>'section_id' = $1
			   AND (relation->'dd1767'->0->>'diffusion_action')::int = $2`,
			[String(sectionId), DIFFUSION_ACTION.unpublishPending],
		)) as { decided_by: string | null }[];
		expect(rows.map((row) => row.decided_by)).toEqual([DECIDED_BY_RUNNER]);
		await sql.unsafe(
			`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_id' = $1`,
			[String(sectionId)],
		);
	});

	test('P1: a verdict that cannot be read touches nothing — pending, one more attempt', async () => {
		silence();
		const row = await pendingRow(ABSENT_ID);
		const calls = executor('confirm');
		const settled = await settlePendingRowForTests(row, {
			verdicts: verdictProbe(new Error('injected: statement timeout')),
			targets: REAL_TARGETS,
		});
		expect(settled).toBe(false);
		expect(calls).toEqual([]);
		const after = await ledgerRow(row.section_id);
		expect(after.action).toBe(DIFFUSION_ACTION.unpublishPending);
		expect(after.stamp.attempts).toBe(1);
		expect(after.stamp.terminal).toBeUndefined();
	});

	// --------------------------------------------------------------- P2

	test('P2: an element that no longer addresses the section is TERMINAL (reported), never rotated', async () => {
		const row = await pendingRow(ABSENT_ID);
		const calls = executor('confirm');
		const settled = await settlePendingRowForTests(row, {
			verdicts: verdictProbe('absent'),
			targets: async () => [],
		});
		expect(settled).toBe(false);
		expect(calls).toEqual([]);
		const after = await ledgerRow(row.section_id);
		expect(after.action).toBe(DIFFUSION_ACTION.unpublishPending);
		expect(String(after.stamp.terminal)).toContain(`no longer publishes section '${SQL_SECTION}'`);
	});

	test('P2: target resolution that throws keeps the row retryable (not terminal)', async () => {
		silence();
		const row = await pendingRow(ABSENT_ID);
		const calls = executor('confirm');
		await settlePendingRowForTests(row, {
			verdicts: verdictProbe('absent'),
			targets: async () => {
				throw new Error('injected: ontology read failed');
			},
		});
		expect(calls).toEqual([]);
		const after = await ledgerRow(row.section_id);
		expect(after.action).toBe(DIFFUSION_ACTION.unpublishPending);
		expect(after.stamp.terminal).toBeUndefined();
		expect(after.stamp.attempts).toBe(1);
	});

	// --------------------------------------------------------------- P3

	test('P3 LIVE: errno 1044 (database access DENIED) is not proof of absence — the target stays pending', async () => {
		silence();
		// The leg proves its premise: this name answers 1044 on the lane's server.
		let errno: number | undefined;
		try {
			await getTargetPool(UNGRANTED_DB).unsafe('SELECT 1', []);
		} catch (error) {
			errno = (error as MariadbErrorLike).errno;
		}
		expect(errno).toBe(1044);
		const result = await executeSqlDeleteTargets([
			{ database_name: UNGRANTED_DB, table_name: 'zzd_any', section_ids: [ABSENT_ID] },
		]);
		expect(result.deleted, 'a denied database was confirmed "unpublished"').toEqual([]);
		expect(result.errors).toHaveLength(1);
	});

	test('P3: an executor that confirms nothing leaves the row pending', async () => {
		silence();
		const row = await pendingRow(ABSENT_ID);
		executor('deny');
		const settled = await settlePendingRowForTests(row, {
			verdicts: verdictProbe('absent'),
			targets: REAL_TARGETS,
		});
		expect(settled).toBe(false);
		expect((await ledgerRow(row.section_id)).action).toBe(DIFFUSION_ACTION.unpublishPending);
	});

	// --------------------------------------------------------------- P4

	test('P3 DRAIN: a server that does not answer is asked ONCE per drain; the other target is still settled (RDA-794)', async () => {
		silence();
		await sql.unsafe(`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'`);
		const down = [];
		for (const id of deletedIds.slice(0, 3)) down.push(await pendingRow(id));
		const up = await logDiffusionActivity({
			sectionTipo: SQL_SECTION,
			sectionId: ABSENT_ID,
			elementTipo: SQL_PANELS[1].element,
			action: DIFFUSION_ACTION.unpublishPending,
		});
		registerNativeDiffusionSqlDelete(executeSqlDeleteTargets);
		const connections = spyOn(getTargetPool(SQL_PANELS[0].database), 'begin').mockImplementation(
			(() =>
				Promise.reject(
					Object.assign(new Error('injected: connection timeout'), {
						code: 'ERR_MYSQL_CONNECTION_TIMEOUT',
					}),
				)) as never,
		);
		try {
			expect(await retryPendingDiffusion()).toEqual({ total: 4, retried: 1, remaining: 3 });
			expect(connections).toHaveBeenCalledTimes(1);
			for (const row of down) {
				const after = await ledgerRow(row.section_id);
				expect(after.action).toBe(DIFFUSION_ACTION.unpublishPending);
				expect(after.stamp.terminal).toBeUndefined();
			}
			expect((await ledgerRow(up)).action).toBe(DIFFUSION_ACTION.unpublished);
			// the memory is the drain's: the next one asks again
			await retryPendingDiffusion();
			expect(connections).toHaveBeenCalledTimes(2);
		} finally {
			connections.mockRestore();
			await sql.unsafe(`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_tipo = 'dd1758'`);
		}
	});

	test('P4: restored WHILE the removal ran → superseded, never "unpublished"', async () => {
		const row = await pendingRow(ABSENT_ID);
		const calls = executor('confirm');
		const settled = await settlePendingRowForTests(row, {
			verdicts: verdictProbe('absent', 'publishable'),
			targets: REAL_TARGETS,
		});
		expect(settled).toBe(true); // done with — but not as an unpublish
		expect(calls.length).toBe(1);
		const after = await ledgerRow(row.section_id);
		expect(after.action).toBe(DIFFUSION_ACTION.unpublishPending);
		expect(String(after.stamp.superseded)).toContain('while its unpublish ran');
	});

	test('P4 LOCKED (real door): publishable again by the time the door holds its lock → NOTHING removed, superseded', async () => {
		silence();
		const base = mkdtempSync(join(tmpdir(), 'dedalo_w7_fault_locked_'));
		overrideMediaIndexBaseForTests(base);
		const tree = await buildVirtualDiffusionTree(readEnv('DEDALO_DIFFUSION_DOMAIN'));
		if (tree === null) throw new Error('the zzd domain did not resolve after seed');
		const plan = await compileElementPlan(SQL_ELEMENT_ONE, { tree });
		if (plan.target.kind !== 'table') throw new Error(`${SQL_ELEMENT_ONE} is not a table plan`);
		const section = plan.sections.find((entry) => entry.sectionTipo === SQL_SECTION);
		if (section === undefined) throw new Error(`no ${SQL_SECTION} section in the plan`);
		const pool = getTargetPool(plan.target.database);
		const sectionId = deletedIds[4] as number;
		const published = async (): Promise<number> => {
			const rows = (await pool.unsafe(
				`SELECT count(*) AS n FROM \`${section.tableName}\` WHERE section_id = ?`,
				[sectionId],
			)) as { n: number | bigint }[];
			return Number(rows[0]?.n ?? 0);
		};
		try {
			await pool.unsafe(`DROP TABLE IF EXISTS \`${section.tableName}\``, []);
			/** One publication of the record (what a run's writeRows does). */
			const publish = async (): Promise<void> => {
				const session = await mariadbSqlWriter.open(plan);
				await session.ensureSchema();
				await session.writeRows(section, [{ sectionId, lang: 'lg-eng', columns: {} }]);
				await session.close();
			};
			await publish();
			expect(await published()).toBe(1);
			registerNativeDiffusionSqlDelete(executeSqlDeleteTargets);

			// The unlocked precondition reads 'absent'; the record is republished
			// before the door takes its lock — the locked re-check reads publishable.
			const row = await pendingRow(sectionId);
			const settled = await settlePendingRowForTests(row, {
				verdicts: verdictProbe('absent', 'publishable'),
				targets: REAL_TARGETS,
			});
			expect(settled).toBe(true);
			expect(await published(), 'the door DELETEd a record publishable again').toBe(1);
			const after = await ledgerRow(row.section_id);
			expect(after.action).toBe(DIFFUSION_ACTION.unpublishPending);
			expect(String(after.stamp.superseded)).toContain('publishable again');

			// The locked re-check cannot read the verdict → fail closed: nothing
			// removed, one more attempt (never superseded, never flipped).
			const blind = await pendingRow(sectionId);
			const unread = await settlePendingRowForTests(blind, {
				verdicts: verdictProbe('absent', new Error('injected verdict outage under the lock')),
				targets: REAL_TARGETS,
			});
			expect(unread).toBe(false);
			expect(await published(), 'an unreadable locked verdict removed the record').toBe(1);
			const blindRow = await ledgerRow(blind.section_id);
			expect(blindRow.action).toBe(DIFFUSION_ACTION.unpublishPending);
			expect(blindRow.stamp.superseded).toBeUndefined();
			expect(blindRow.stamp.attempts).toBe(1);
			await sql.unsafe(`DELETE FROM "${SCRATCH_ACTIVITY_TABLE}" WHERE section_id = $1`, [
				blind.section_id,
			]);

			// W7 review 2 #1: a RUNNER row (never read 'live') whose record a publication
			// run republished — and superseded — between the precondition and the
			// door's lock: the locked re-check reads the ROW, removes nothing, and the
			// run's stamp survives (no attempt merged over it).
			const outran = await pendingRow(sectionId, DECIDED_BY_RUNNER);
			const publishBetween: SettleProbes['verdicts'] = async (sectionTipo, ids) => {
				await supersedeOwedUnpublishesOnPublish(sectionTipo, ids, SQL_ELEMENT_ONE);
				return new Map(ids.map((id) => [id, 'absent' as MatrixVerdict]));
			};
			expect(
				await settlePendingRowForTests(outran, { verdicts: publishBetween, targets: REAL_TARGETS }),
			).toBe(true);
			expect(await published(), 'the door DELETEd a record its run had just republished').toBe(1);
			const outranRow = await ledgerRow(outran.section_id);
			expect(outranRow.action).toBe(DIFFUSION_ACTION.unpublishPending);
			expect(outranRow.stamp).toEqual({ superseded: REPUBLISHED_REASON });
			// An attempt stamped AFTER the run superseded (here: target resolution
			// fails) MERGES — the superseded key survives, the row stays out of the queue.
			const stamped = await pendingRow(sectionId, DECIDED_BY_RUNNER);
			expect(
				await settlePendingRowForTests(stamped, {
					verdicts: publishBetween,
					targets: async () => {
						throw new Error('injected target outage after the republish');
					},
				}),
			).toBe(false);
			const stampedRow = await ledgerRow(stamped.section_id);
			expect(stampedRow.stamp.superseded).toBe(REPUBLISHED_REASON);
			expect(stampedRow.stamp.attempts).toBe(1);

			// W7 review 3 #2/#4: the door REALLY removed the record (still owed under the
			// lock), then a run republished it and superseded the row BEFORE the flip —
			// the flip must not stamp 'unpublished' on a record that is public again.
			const raced = await pendingRow(sectionId, DECIDED_BY_RUNNER);
			const republishAfterRemoval: SettleProbes['verdicts'] = async (sectionTipo, ids) => {
				if ((await published()) === 0) {
					await publish();
					await supersedeOwedUnpublishesOnPublish(sectionTipo, ids, SQL_ELEMENT_ONE);
				}
				return new Map(ids.map((id) => [id, 'absent' as MatrixVerdict]));
			};
			expect(
				await settlePendingRowForTests(raced, {
					verdicts: republishAfterRemoval,
					targets: REAL_TARGETS,
				}),
			).toBe(true);
			expect(await published(), 'the race was not played: nothing republished').toBe(1);
			const racedRow = await ledgerRow(raced.section_id);
			expect(racedRow.action, 'flipped to unpublished over a republish').toBe(
				DIFFUSION_ACTION.unpublishPending,
			);
			expect(racedRow.stamp.superseded).toBe(REPUBLISHED_REASON);

			// Control, same door: still owed under the lock → removed and flipped.
			const owed = await pendingRow(sectionId);
			const removed = await settlePendingRowForTests(owed, {
				verdicts: verdictProbe('absent'),
				targets: REAL_TARGETS,
			});
			expect(removed).toBe(true);
			expect(await published()).toBe(0);
			expect((await ledgerRow(owed.section_id)).action).toBe(DIFFUSION_ACTION.unpublished);
		} finally {
			overrideMediaIndexBaseForTests(null);
			rmSync(base, { recursive: true, force: true });
			await pool.unsafe(`DROP TABLE IF EXISTS \`${section.tableName}\``, []).catch(() => {});
		}
	}, 60_000);

	test('control: every proof held → flipped to unpublished', async () => {
		const row = await pendingRow(ABSENT_ID);
		executor('confirm');
		const settled = await settlePendingRowForTests(row, {
			verdicts: verdictProbe('absent'),
			targets: REAL_TARGETS,
		});
		expect(settled).toBe(true);
		expect((await ledgerRow(row.section_id)).action).toBe(DIFFUSION_ACTION.unpublished);
	});

	// ------------------------------------------------------- the runner side

	test('RUNNER: removeRecords that cannot withdraw the markers → unconfirmed, a run error AND durable pending debt', async () => {
		silence();
		const base = mkdtempSync(join(tmpdir(), 'dedalo_w7_fault_markers_'));
		overrideMediaIndexBaseForTests(base);
		const tree = await buildVirtualDiffusionTree(readEnv('DEDALO_DIFFUSION_DOMAIN'));
		if (tree === null) throw new Error('the zzd domain did not resolve after seed');
		const plan = await compileElementPlan(SQL_ELEMENT_ONE, { tree });
		if (plan.target.kind !== 'table') throw new Error(`${SQL_ELEMENT_ONE} is not a table plan`);
		const section = plan.sections.find((entry) => entry.sectionTipo === SQL_SECTION);
		if (section === undefined) throw new Error(`no ${SQL_SECTION} section in the plan`);
		const pool = getTargetPool(plan.target.database);
		const sectionId = deletedIds[1] as number;
		let unlinkSpy: ReturnType<typeof spyOn> | null = null;
		try {
			await pool.unsafe(`DROP TABLE IF EXISTS \`${section.tableName}\``, []);
			const session = await mariadbSqlWriter.open(plan);
			await session.ensureSchema();
			await session.writeRows(section, [{ sectionId, lang: 'lg-eng', columns: {} }]);
			// The fault: the marker store refuses the withdrawal (EACCES).
			unlinkSpy = spyOn(nodeFs.promises, 'unlink').mockImplementation((async () => {
				throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' });
			}) as typeof nodeFs.promises.unlink);
			const direct = await session.removeRecords(section, [sectionId]);
			expect(direct.unconfirmed?.sectionIds).toEqual([sectionId]);

			// Through the runner's door: an error line and one pending row.
			await session.writeRows(section, [{ sectionId, lang: 'lg-eng', columns: {} }]);
			const errorLines: string[] = [];
			await removeOrLedgerDebt(session, section, [sectionId], {
				elementTipo: SQL_ELEMENT_ONE,
				userId: 77,
				errorLines,
			});
			expect(errorLines).toHaveLength(1);
			expect(errorLines[0]).toContain('ledgered pending');
			const owed = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM "${SCRATCH_ACTIVITY_TABLE}"
				 WHERE section_tipo = 'dd1758'
				   AND relation->'dd1763'->0->>'section_id' = $1
				   AND (relation->'dd1767'->0->>'diffusion_action')::int = $2`,
				[String(sectionId), DIFFUSION_ACTION.unpublishPending],
			)) as { n: number }[];
			expect(owed[0]?.n).toBe(1);
			await session.close();
		} finally {
			unlinkSpy?.mockRestore();
			overrideMediaIndexBaseForTests(null);
			rmSync(base, { recursive: true, force: true });
			await pool.unsafe(`DROP TABLE IF EXISTS \`${section.tableName}\``, []).catch(() => {});
		}
	}, 60_000);

	/**
	 * RCY-244: removeRecords that THROWS once a DELETE may have committed. The
	 * DELETEs autocommit statement by statement, so a failure at the global
	 * table's DELETE (or a dropped connection) leaves the record half-withdrawn:
	 * that must come back unconfirmed (durable pending debt), with the markers
	 * withdrawn anyway (media fails closed) — never a bare throw that fails the
	 * run with no record of the removal.
	 */
	for (const fault of [
		{ name: 'the GLOBAL table DELETE after the source DELETE committed', at: 'global' },
		{ name: 'the FIRST (source) DELETE — its commit cannot be disproved', at: 'source' },
	] as const) {
		test(`RUNNER: removeRecords that throws at ${fault.name} → unconfirmed, markers withdrawn, durable pending debt (RCY-244)`, async () => {
			silence();
			const base = mkdtempSync(join(tmpdir(), 'dedalo_rcy244_rows_'));
			overrideMediaIndexBaseForTests(base);
			const tree = await buildVirtualDiffusionTree(readEnv('DEDALO_DIFFUSION_DOMAIN'));
			if (tree === null) throw new Error('the zzd domain did not resolve after seed');
			const plan = await compileElementPlan(SQL_ELEMENT_ONE, { tree });
			if (plan.target.kind !== 'table') throw new Error(`${SQL_ELEMENT_ONE} is not a table plan`);
			const section = plan.sections.find((entry) => entry.sectionTipo === SQL_SECTION);
			if (section === undefined) throw new Error(`no ${SQL_SECTION} section in the plan`);
			const pool = getTargetPool(plan.target.database);
			// A fresh id (created + deleted here): no other leg's ledger row names it.
			const sectionId = await insertMatrixRecordWithCounter(TABLE, SQL_SECTION, {
				data: { label: 'rcy244: a record whose unpublish throws' },
			});
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				SQL_SECTION,
				sectionId,
			]);
			// The global table never exists: only the injected fault answers for it.
			const globalTable = 'zz_rcy244_global';
			const withGlobal = {
				...section,
				globalTables: [{ schema: { tableName: globalTable } }],
			} as unknown as typeof section;
			const failingTable = fault.at === 'global' ? globalTable : section.tableName;
			const marker = join(
				base,
				'dbs',
				plan.target.database,
				section.tableName,
				`${SQL_SECTION}_${sectionId}`,
			);
			const published = async (): Promise<number> => {
				const rows = (await pool.unsafe(
					`SELECT count(*) AS n FROM \`${section.tableName}\` WHERE section_id = ?`,
					[sectionId],
				)) as { n: number | bigint }[];
				return Number(rows[0]?.n ?? 0);
			};
			const original = pool.unsafe.bind(pool);
			let unsafeSpy: ReturnType<typeof spyOn> | null = null;
			try {
				await pool.unsafe(`DROP TABLE IF EXISTS \`${section.tableName}\``, []);
				const session = await mariadbSqlWriter.open(plan);
				await session.ensureSchema();
				await session.writeRows(section, [{ sectionId, lang: 'lg-eng', columns: {} }]);
				expect(nodeFs.existsSync(marker), 'the publish minted no marker').toBe(true);
				// The fault: the DELETE on `failingTable` dies (connection lost, errno 2013).
				unsafeSpy = spyOn(pool, 'unsafe').mockImplementation(((
					statement: string,
					params?: unknown[],
				) => {
					if (/\bDELETE\s+FROM\b/i.test(statement) && statement.includes(failingTable)) {
						return Promise.reject(
							Object.assign(new Error('injected: Lost connection to server during query'), {
								errno: 2013,
							}),
						);
					}
					return original(statement, params as never);
				}) as never);

				const direct = await session.removeRecords(withGlobal, [sectionId]);
				expect(direct.unconfirmed?.sectionIds).toEqual([sectionId]);
				expect(direct.unconfirmed?.reason).toBe('rows not removed (cause in the server log)');
				expect(nodeFs.existsSync(marker), 'the media stayed public after a failed unpublish').toBe(
					false,
				);
				expect(await published()).toBe(fault.at === 'global' ? 0 : 1);

				// Through the runner's door: an error line and one durable pending row.
				const errorLines: string[] = [];
				await removeOrLedgerDebt(session, withGlobal, [sectionId], {
					elementTipo: SQL_ELEMENT_ONE,
					userId: 77,
					errorLines,
				});
				expect(errorLines).toHaveLength(1);
				expect(errorLines[0]).toContain('ledgered pending');
				const owed = (await sql.unsafe(
					`SELECT count(*)::int AS n FROM "${SCRATCH_ACTIVITY_TABLE}"
					 WHERE section_tipo = 'dd1758'
					   AND relation->'dd1763'->0->>'section_id' = $1
					   AND (relation->'dd1767'->0->>'diffusion_action')::int = $2`,
					[String(sectionId), DIFFUSION_ACTION.unpublishPending],
				)) as { n: number }[];
				expect(owed[0]?.n).toBe(1);
				unsafeSpy.mockRestore();
				unsafeSpy = null;
				await session.close();
			} finally {
				unsafeSpy?.mockRestore();
				overrideMediaIndexBaseForTests(null);
				rmSync(base, { recursive: true, force: true });
				await pool.unsafe(`DROP TABLE IF EXISTS \`${section.tableName}\``, []).catch(() => {});
			}
		}, 60_000);
	}

	test('RUNNER control: a removal the writer proves complete ledgers nothing', async () => {
		const errorLines: string[] = [];
		await removeOrLedgerDebt(
			{ removeRecords: async () => ({ written: 0, deleted: 1 }) },
			{ sectionTipo: SQL_SECTION } as Parameters<typeof removeOrLedgerDebt>[1],
			[deletedIds[2] as number],
			{ elementTipo: SQL_ELEMENT_ONE, userId: 77, errorLines },
		);
		expect(errorLines).toEqual([]);
		const owed = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${SCRATCH_ACTIVITY_TABLE}"
			 WHERE section_tipo = 'dd1758' AND relation->'dd1763'->0->>'section_id' = $1`,
			[String(deletedIds[2])],
		)) as { n: number }[];
		expect(owed[0]?.n).toBe(0);
	});
});
