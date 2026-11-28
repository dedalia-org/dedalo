/**
 * RCD-24 — DURABLE OBSERVER OBLIGATIONS: the post-COMMIT observer recompute of a
 * record write survives the process (WC-2026-11-28-durable-observer-obligations).
 *
 * THE FINDING. The obligation ledger (section_record/obligation_ledger.ts) queued
 * each write's observer drain on the commit-only lane IN MEMORY: a restart, an
 * OOM or a SIGTERM past grace between COMMIT and drain lost the recompute, and
 * every mirror it owed stayed stale with no trace (observer_reconcile is
 * operator-scheduled). Now every entry that owes propagation is ALSO a dd1604
 * Pending task (matrix_pending_task, migration 0016), written INSIDE the save
 * transaction, deleted by the drain that settles it, replayed by the next boot.
 *
 * WHAT IS ASSERTED — outcomes on the marked suite DB, never spellings:
 *   A  CRASH between COMMIT and drain, in a REAL child process (it exits from a
 *      commit action queued ahead of the ledger's): the write is committed, the
 *      mirror is stale, a pending row names the write; the boot replay
 *      recomputes the mirror and deletes the row.
 *   B  a ROLLED-BACK save leaves no row; a SAVEPOINT rollback drops exactly its
 *      own row; the row is written INSIDE the save transaction (visible there);
 *      a committed save's drain leaves no row behind.
 *   C  a drain that FAILS keeps its row: attempts + 1 and the last error per
 *      replay, state `failed` at PENDING_TASK_MAX_ATTEMPTS, never replayed after;
 *      a clean replay of a recompute task repairs a planted drift.
 *   D  graceful shutdown WAITS for a drain in flight (awaitObligationDrains):
 *      0 left with a generous deadline, the one left reported at a tight one.
 *   E  no dd1604 id through matrix_counter (owner condition 2): every counter /
 *      explicit-id door refuses matrix_pending_task, every user door refuses
 *      dd1604 (consultation-only), and no matrix_counter row exists for it.
 *   F  a database LACKING the table (pre-0016: a seed restore with 0016 undone)
 *      is migrated by the REAL boot runner (runBootSchema, a child on that
 *      database), and the store works there: the same shape as the suite DB's,
 *      a committed row readable, a rolled-back one absent, a delete settles.
 *
 * SITUATION: the `zzot` observer term fixture (test/helpers/observer_term_seed.ts)
 * — referencers created at runtime, the fixture dropped whole in afterAll, its
 * residue asserted 0; every pending row this file plants or leaves is deleted;
 * the scratch database of F is dropped.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from '@babel/parser';
import { config } from '../../src/config/config.ts';
import { getCounters } from '../../src/core/api/counters.ts';
import { BULK_WRITABLE_MATRIX_TABLES, MATRIX_TABLE_ALLOWLIST } from '../../src/core/db/matrix.ts';
import {
	absorbComponentItemIds,
	allocateComponentItemId,
	appendMatrixKeyItems,
	deleteMatrixRecord,
	insertMatrixRecordIfAbsent,
	insertMatrixRecordWithCounter,
	insertMatrixRecordWithExplicitId,
	insertMatrixRowSequenceId,
	lockMatrixRowsForKeyShare,
	lockMatrixRowsForUpdate,
	pruneMatrixEventRowsByAge,
	readMatrixKeyForShare,
	readMatrixKeyForUpdate,
	registerTableWriteCapability,
	updateMatrixKeyData,
	updateMatrixKeysData,
	updateMatrixRecord,
} from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { SEED_DUMP_PATH } from '../../src/core/install/paths.ts';
import type { DbConnDescriptor } from '../../src/core/install/pg_exec.ts';
import { currentApplicationLang, currentDataLang } from '../../src/core/resolve/request_lang.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import * as observers from '../../src/core/section/record/observers.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	awaitObligationDrains,
	enqueueObservedChange,
	OBSERVER_OBLIGATION_KIND,
	type ObligationReplayOutcome,
	REPLAY_PAGE,
	replayPendingObligations,
	storedChangeOf,
} from '../../src/core/section_record/obligation_ledger.ts';
import * as store from '../../src/core/section_record/pending_task_store.ts';
import {
	deletePendingTask,
	insertPendingTask,
	markPendingTaskRunning,
	PENDING_TASK_MAX_ATTEMPTS,
	PENDING_TASK_TABLE,
	pendingTaskHighWater,
} from '../../src/core/section_record/pending_task_store.ts';
import { currentPrincipal } from '../../src/core/security/request_context.ts';
import { executeMoveLang } from '../../src/core/update/transform/lang.ts';
import { TransformRecorder } from '../../src/core/update/transform/report.ts';
import { executeMoveToTable } from '../../src/core/update/transform/tables.ts';
import { childDriver, driverResult, repoModule } from '../helpers/child_driver.ts';
import { holdRows, waitUntilBlockedBy } from '../helpers/lock_wait.ts';
import { moduleRuntimeExports } from '../helpers/matrix_writer_closure.ts';
import {
	dropObserverTerm,
	ensureObserverTerm,
	INDEXER,
	MIRROR,
	REF_SECTION,
	TERM_SECTION,
} from '../helpers/observer_term_seed.ts';
import { sweepOrphanScratchDatabases } from '../helpers/scratch_database.ts';
import { column, restoreSeedRaw } from '../helpers/seed_contract.ts';
import { markProcessesDir } from '../helpers/test_media_root.ts';

const TABLE = 'matrix_test';
const USER_ID = -1;
const T58 = 58;
const driver = childDriver('durable_obligation');

/**
 * The store's REAL refusal on a database 0016 has not reached: the real
 * insertPendingTask, run inside a transaction that first renames the table
 * away — then rolled back, the table back under its name. Captured once
 * (beforeAll); the caller-side legs' stubs throw THIS error, never a copy.
 */
let realMissingTable: unknown;

async function captureMissingTableRefusal(): Promise<unknown> {
	let caught: unknown;
	await withTransaction(async () => {
		await sql.unsafe(
			`ALTER TABLE "${PENDING_TASK_TABLE}" RENAME TO "${PENDING_TASK_TABLE}_gate_hidden"`,
		);
		caught = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: TERM_SECTION, sectionId: T58 },
			payload: { v: 2 },
			actor: USER_ID,
			now: new Date(),
		}).then(
			(id) => new Error(`durable_obligation: the store wrote row ${id} into a missing table`),
			(error: unknown) => error,
		);
		throw new Error('durable_obligation: rollback the rename');
	}).catch((error: Error) => {
		if (error.message !== 'durable_obligation: rollback the rename') throw error;
	});
	return caught;
}

/** A stubbed insert that refuses as the real store does on a pre-0016 database. */
async function missingTable(): Promise<number> {
	throw realMissingTable;
}

/** Every pending row id this file planted (deleted in afterAll whatever happened). */
const planted: number[] = [];

const indexerLocator = (term: number) => ({
	type: 'dd96',
	section_tipo: TERM_SECTION,
	section_id: term,
	from_component_tipo: INDEXER,
});

async function newRef(): Promise<number> {
	return createSectionRecord(REF_SECTION, USER_ID);
}

async function saveIndexer(sectionId: number, terms: number[]): Promise<void> {
	const result = await saveComponentData({
		componentTipo: INDEXER,
		sectionTipo: REF_SECTION,
		sectionId,
		lang: 'lg-nolan',
		userId: USER_ID,
		changedData: [{ action: 'set_data', id: null, value: terms.map(indexerLocator) }] as never,
	});
	expect(result.ok, result.message).toBe(true);
}

/** The referencer ids the term's MIRROR lists. */
async function mirrorOf(term: number): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, term, MIRROR],
	)) as { value: unknown }[];
	const bag = rows[0]?.value;
	return (Array.isArray(bag) ? bag : [])
		.filter((entry) => (entry as { section_tipo?: unknown }).section_tipo === REF_SECTION)
		.map((entry) => Number((entry as { section_id: unknown }).section_id))
		.sort((a, b) => a - b);
}

/** Remove one referencer from the term's mirror WITHOUT propagating (raw, suite DB). */
async function plantMirrorDrift(term: number, referencer: number): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET relation = jsonb_set(relation, ARRAY[$3::text],
		   COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(relation->$3) e
		              WHERE NOT (e->>'section_tipo' = $4 AND (e->>'section_id')::int = $5)), '[]'::jsonb))
		  WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, term, MIRROR, REF_SECTION, referencer],
	);
}

/** One pending row as stored (the dd1604 slots this file reads). */
interface StoredTask {
	section_id: number;
	state: string;
	attempts: number;
	last_error: string | null;
}

/** The pending rows naming one record (dd1609 / dd1610). */
async function tasksFor(sectionTipo: string, sectionId: number): Promise<StoredTask[]> {
	return (await sql.unsafe(
		`SELECT section_id,
		        string->'dd1608'->0->>'value' AS state,
		        (number->'dd1612'->0->>'value')::int AS attempts,
		        string->'dd1616'->0->>'value' AS last_error
		   FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604'
		    AND string->'dd1609'->0->>'value' = $1
		    AND (number->'dd1610'->0->>'value')::int = $2
		  ORDER BY section_id`,
		[sectionTipo, sectionId],
	)) as StoredTask[];
}

/** One pending row by id (undefined = gone). */
async function taskById(id: number): Promise<StoredTask | undefined> {
	const rows = (await sql.unsafe(
		`SELECT section_id,
		        string->'dd1608'->0->>'value' AS state,
		        (number->'dd1612'->0->>'value')::int AS attempts,
		        string->'dd1616'->0->>'value' AS last_error
		   FROM "${PENDING_TASK_TABLE}" WHERE section_tipo = 'dd1604' AND section_id = $1`,
		[id],
	)) as StoredTask[];
	return rows[0];
}

/** Plant a `recompute` obligation of the term's MIRROR (a covered-slot recompute entry). */
async function plantRecomputeTask(
	term: number,
	extra: Record<string, unknown> = {},
): Promise<number> {
	const now = new Date();
	const id = await insertPendingTask({
		kind: OBSERVER_OBLIGATION_KIND,
		target: { sectionTipo: TERM_SECTION, sectionId: term },
		payload: {
			v: 2,
			group: `gate:${crypto.randomUUID()}`,
			target: { table: TABLE, sectionTipo: TERM_SECTION, sectionId: term },
			changes: [],
			selfRecompute: [MIRROR],
			verbatim: false,
			origin: 'recompute',
			written: [],
			actor: USER_ID,
			now: now.toISOString(),
			langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
			...extra,
		},
		actor: USER_ID,
		now,
	});
	planted.push(id);
	return id;
}

beforeAll(async () => {
	await ensureObserverTerm();
	realMissingTable = await captureMissingTableRefusal();
	// Drain whatever an earlier run left (rows are this suite DB's own), so the
	// failure legs below only touch the rows they plant.
	await replayPendingObligations(await pendingTaskHighWater());
}, 120_000);

/** Delete every pending row naming this file's fixture records (planted or left by a drain). */
async function sweepFixtureTasks(): Promise<void> {
	for (const id of planted.splice(0)) await deletePendingTask(id);
	for (const id of (await sql.unsafe(
		`SELECT section_id FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604' AND string->'dd1609'->0->>'value' IN ($1, $2)`,
		[REF_SECTION, TERM_SECTION],
	)) as { section_id: number }[]) {
		await deletePendingTask(Number(id.section_id));
	}
}

afterAll(async () => {
	await sweepFixtureTasks();
	expect(await dropObserverTerm(), 'zzot residue after drop').toBe(0);
	driver.dispose();
}, 120_000);

/**
 * The exported FUNCTIONS of a module, read off its parsed source: is it a DOOR
 * (ASYNC — a statement can only run awaited — with a parameter naming a table:
 * `tableName`, or a `MatrixRowRef` row set), and does it declare the capability
 * (`capability?: symbol`)? A synchronous helper taking a table name (a name
 * derivation, an SQL-fragment builder, the registration) issues no statement.
 */
function exportedSignatures(
	source: string,
): Map<string, { takesTable: boolean; capable: boolean }> {
	type Node = { type: string; [key: string]: unknown };
	const program = (
		parse(source, { sourceType: 'module', plugins: ['typescript'] }) as unknown as {
			program: { body: Node[] };
		}
	).program;
	const out = new Map<string, { takesTable: boolean; capable: boolean }>();
	for (const statement of program.body) {
		if (statement.type !== 'ExportNamedDeclaration') continue;
		const fn = statement.declaration as Node | null;
		if (fn?.type !== 'FunctionDeclaration') continue;
		let takesTable = false;
		let capable = false;
		for (const raw of fn.params as Node[]) {
			const param = (raw.type === 'AssignmentPattern' ? raw.left : raw) as Node;
			const annotation = JSON.stringify(
				(param.typeAnnotation as Node | undefined)?.typeAnnotation ?? null,
			);
			if (param.name === 'tableName' || annotation.includes('"MatrixRowRef"')) takesTable = true;
			if (
				param.name === 'capability' &&
				param.optional === true &&
				annotation.includes('TSSymbolKeyword')
			)
				capable = true;
		}
		out.set((fn.id as { name: string }).name, {
			takesTable: takesTable && fn.async === true,
			capable,
		});
	}
	return out;
}

describe('A: a crash between COMMIT and drain is replayed by the next boot', () => {
	test('the child dies after COMMIT, before the drain; the replay recomputes the mirror and deletes the row', async () => {
		const r = await newRef();
		expect(await mirrorOf(T58)).not.toContain(r); // FLOOR
		const child = await driver.run(
			'crash_after_commit.ts',
			`
await import(${repoModule('src/core/components/registry.ts')});
const { registerCommitAction, withTransaction } = await import(${repoModule('src/core/db/postgres.ts')});
const { saveComponentData } = await import(${repoModule('src/core/section/record/save_component.ts')});
await withTransaction(async () => {
	// queued AHEAD of the ledger's drain: the process dies right after COMMIT
	registerCommitAction(() => {
		console.log('RESULT ' + JSON.stringify({ died: 'after-commit' }));
		process.exit(0);
	});
	const result = await saveComponentData({
		componentTipo: ${JSON.stringify(INDEXER)},
		sectionTipo: ${JSON.stringify(REF_SECTION)},
		sectionId: ${r},
		lang: 'lg-nolan',
		userId: ${USER_ID},
		changedData: [{ action: 'set_data', id: null, value: [${JSON.stringify(indexerLocator(T58))}] }],
	});
	if (!result.ok) throw new Error('save refused: ' + result.message);
});
console.log('RESULT ' + JSON.stringify({ died: 'never' }));
`,
			{},
		);
		expect(driverResult<{ died: string }>(child.stdout, child.stderr), child.stderr).toEqual({
			died: 'after-commit',
		});
		// The write is committed; its observer drain never ran.
		expect(
			await mirrorOf(T58),
			'the child drained after all — the crash leg is vacuous',
		).not.toContain(r);
		const left = await tasksFor(REF_SECTION, r);
		expect(
			left.map((task) => task.state),
			'the committed write left NO durable obligation: a restart in the gap loses the recompute',
		).toEqual(['pending']);
		// The next boot: high water read pre-listen, replay post-listen.
		const outcome = await replayPendingObligations(await pendingTaskHighWater());
		expect(outcome.replayed).toBeGreaterThanOrEqual(1);
		expect(await mirrorOf(T58), 'the replay did not recompute the stale mirror').toContain(r);
		expect(await tasksFor(REF_SECTION, r), 'the settled task was not deleted').toEqual([]);
	}, 120_000);
});

describe('B: the row rides the save transaction', () => {
	test('a ROLLED-BACK save leaves no row', async () => {
		const r = await newRef();
		await expect(
			withTransaction(async () => {
				await saveIndexer(r, [T58]);
				expect(
					(await tasksFor(REF_SECTION, r)).length,
					'no row INSIDE the save transaction — it is not written with the obligation',
				).toBe(1);
				const [row] = (await sql.unsafe(
					`SELECT relation->'dd1615'->0 AS who, misc->'dd1611'->0->'value' AS payload
					   FROM "${PENDING_TASK_TABLE}"
					  WHERE section_tipo = 'dd1604' AND string->'dd1609'->0->>'value' = $1
					    AND (number->'dd1610'->0->>'value')::int = $2`,
					[REF_SECTION, r],
				)) as { who: { section_id: unknown }; payload: { changes: Record<string, unknown>[] } }[];
				// the int-canonical locator law (WC-2026-08-10-section-id-int-canonical)
				expect(typeof row?.who.section_id, 'dd1615 section_id is not an int').toBe('number');
				// ADDRESSES only: the saved locators projected, the verdict, no before-image
				expect(row?.payload.changes).toEqual([
					{
						tipo: INDEXER,
						saved: [indexerLocator(T58)],
						removed: [],
						unchanged: false,
					},
				]);
				throw new Error('durable_obligation: injected rollback');
			}),
		).rejects.toThrow('injected rollback');
		expect(await tasksFor(REF_SECTION, r)).toEqual([]);
	}, 60_000);

	test('a SAVEPOINT rollback drops exactly its own row; the committed one is settled', async () => {
		const kept = await newRef();
		const undone = await newRef();
		await withTransaction(async () => {
			await saveIndexer(kept, [T58]);
			await sql.unsafe('SAVEPOINT durable_obligation_sp');
			await saveIndexer(undone, [T58]);
			expect((await tasksFor(REF_SECTION, undone)).length).toBe(1);
			await sql.unsafe('ROLLBACK TO SAVEPOINT durable_obligation_sp');
		});
		expect(await tasksFor(REF_SECTION, undone)).toEqual([]);
		expect(await tasksFor(REF_SECTION, kept), 'the drained obligation left its row').toEqual([]);
		expect(await mirrorOf(T58)).toContain(kept);
	}, 60_000);

	test('a committed save (its own transaction) leaves no row once its drain settled', async () => {
		const r = await newRef();
		await saveIndexer(r, [T58]);
		expect(await mirrorOf(T58)).toContain(r);
		expect(await tasksFor(REF_SECTION, r)).toEqual([]);
	}, 60_000);
});

describe('C: a failed drain keeps its row, bounded', () => {
	test('attempts + 1 and the last error per replay; failed at the bound, never replayed after', async () => {
		const id = await plantRecomputeTask(T58);
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(async () => {
			throw new Error('durable_obligation: injected recompute failure');
		});
		try {
			for (let attempt = 1; attempt <= PENDING_TASK_MAX_ATTEMPTS; attempt += 1) {
				await replayPendingObligations(id);
				const task = await taskById(id);
				expect(task?.attempts, `attempt ${attempt}`).toBe(attempt);
				// the step and the code — never the raw exception text (SEC-18; it is in the log)
				expect(task?.last_error ?? '').toContain(
					"recompute of 'zzot4' failed (internal.unexpected)",
				);
				expect(task?.last_error ?? '').not.toContain('injected recompute failure');
				expect(task?.state).toBe(attempt < PENDING_TASK_MAX_ATTEMPTS ? 'pending' : 'failed');
			}
			const calls = spy.mock.calls.length;
			await replayPendingObligations(id);
			expect(spy.mock.calls.length, 'a FAILED task was replayed again').toBe(calls);
			expect((await taskById(id))?.attempts).toBe(PENDING_TASK_MAX_ATTEMPTS);
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test('the CLAIM spends the attempt before the drain runs (a drain that kills its process still counts); a row at the bound is abandoned undrained', async () => {
		const id = await plantRecomputeTask(T58);
		let seenDuringDrain: StoredTask | undefined;
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(async () => {
			seenDuringDrain = await taskById(id);
			throw new Error('durable_obligation: injected recompute failure');
		});
		try {
			await replayPendingObligations(id);
			expect(seenDuringDrain?.state, 'claimed before the drain').toBe('running');
			expect(seenDuringDrain?.attempts, 'the attempt counted BEFORE the drain').toBe(1);
			expect((await taskById(id))?.attempts, 'the failure does not count it twice').toBe(1);
			// a process that died DURING its last allowed attempt: the claim counted it
			await markPendingTaskRunning(id, PENDING_TASK_MAX_ATTEMPTS, new Date());
			const calls = spy.mock.calls.length;
			const outcome = await replayPendingObligations(id);
			expect(spy.mock.calls.length, 'a spent row was drained again').toBe(calls);
			expect(outcome.failed).toBeGreaterThanOrEqual(1);
			const task = await taskById(id);
			expect(task?.state).toBe('failed');
			expect(task?.last_error ?? '').toContain('died during drain attempt');
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test("a row ABOVE the high-water mark (this process's own) is left alone by the replay", async () => {
		const id = await plantRecomputeTask(T58);
		await replayPendingObligations(id - 1);
		const task = await taskById(id);
		expect(task?.state, 'a live row was claimed by the replay').toBe('pending');
		expect(task?.attempts).toBe(0);
		await replayPendingObligations(id); // FLOOR: at the mark it IS replayed (and settles)
		expect(await taskById(id)).toBeUndefined();
	}, 60_000);

	test("the replay drains under the WRITER's snapshotted identity (principal + langs), not the boot's empty scope", async () => {
		const id = await plantRecomputeTask(T58, {
			principal: { userId: -1, isGlobalAdmin: true, isDeveloper: false },
			langs: { applicationLang: 'lg-spa', dataLang: 'lg-cat' },
		});
		let seen: { principal: unknown; dataLang: string; applicationLang: string } | undefined;
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(async () => {
			seen = {
				principal: currentPrincipal(),
				dataLang: currentDataLang(),
				applicationLang: currentApplicationLang(),
			};
		});
		try {
			expect(currentPrincipal(), 'FLOOR: the gate itself runs with no principal').toBeUndefined();
			await replayPendingObligations(id);
			expect(seen).toEqual({
				principal: { userId: -1, isGlobalAdmin: true, isDeveloper: false },
				dataLang: 'lg-cat',
				applicationLang: 'lg-spa',
			});
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test('a clean replay of a recompute task repairs a planted drift and deletes the row', async () => {
		const r = await newRef();
		await saveIndexer(r, [T58]);
		await plantMirrorDrift(T58, r);
		expect(await mirrorOf(T58)).not.toContain(r); // FLOOR
		const id = await plantRecomputeTask(T58);
		await replayPendingObligations(id);
		expect(await mirrorOf(T58)).toContain(r);
		expect(await taskById(id)).toBeUndefined();
	}, 60_000);
});

describe('D: graceful shutdown waits for the drains in flight', () => {
	test('a slow drain is awaited inside the deadline; a tight deadline reports it', async () => {
		const original = observers.recomputeMirrorAndHop;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(
			async (...args: Parameters<typeof original>) => {
				started.resolve();
				await release.promise;
				return original(...args);
			},
		);
		try {
			const tight = await plantRecomputeTask(T58);
			const slowA = replayPendingObligations(tight);
			await started.promise; // the drain is in flight NOW — no wall-clock guess
			setTimeout(() => release.resolve(), 300);
			expect(
				await awaitObligationDrains(Date.now() + 10),
				'the drain in flight was not counted (the replay unit + its row drain)',
			).toBe(2);
			expect(await awaitObligationDrains(Date.now() + 10_000)).toBe(0);
			await slowA;
			expect(await taskById(tight), 'the awaited drain did not settle').toBeUndefined();
		} finally {
			release.resolve();
			spy.mockRestore();
		}
	}, 60_000);

	test('a REPLAY is tracked as one unit and stops claiming once stopping: the unclaimed row keeps its state', async () => {
		// ONE original transaction: the stop is asked between rows of a group, not only between groups
		const group = `gate:${crypto.randomUUID()}`;
		const first = await plantRecomputeTask(T58, { group });
		const second = await plantRecomputeTask(T58, { group });
		let stopping = false;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = observers.recomputeMirrorAndHop;
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(
			async (...args: Parameters<typeof original>) => {
				started.resolve();
				await release.promise;
				return original(...args);
			},
		);
		try {
			const replay = replayPendingObligations(second, () => stopping);
			await started.promise;
			stopping = true; // SIGTERM while the first row drains
			setTimeout(() => release.resolve(), 200);
			expect(
				await awaitObligationDrains(Date.now() + 30_000),
				'shutdown returned while the replay still ran',
			).toBe(0);
			const outcome = await replay;
			expect(outcome.stopped).toBeGreaterThanOrEqual(1);
			expect(await taskById(first), 'the row in flight did not settle').toBeUndefined();
			const left = await taskById(second);
			expect(left?.state, 'a stopping replay claimed a new row').toBe('pending');
			expect(left?.attempts).toBe(0);
		} finally {
			release.resolve();
			spy.mockRestore();
		}
		await replayPendingObligations(second); // the next boot drains it
		expect(await taskById(second)).toBeUndefined();
	}, 60_000);

	test('between two rows (no drain in flight) shutdown still waits: the replay itself is tracked', async () => {
		const first = await plantRecomputeTask(T58);
		const second = await plantRecomputeTask(T58);
		// the SECOND row's claim waits on its own dd1604 row: the first has settled, nothing drains
		const holder = await holdRows([
			{ table: PENDING_TASK_TABLE, sectionTipo: 'dd1604', sectionId: second },
		]);
		let released = false;
		try {
			const replay = replayPendingObligations(second);
			expect(await waitUntilBlockedBy(holder.pid, 1, 30_000), 'the claim never waited').toBe(true);
			expect(await taskById(first), 'FLOOR: the first row settled').toBeUndefined();
			expect(
				await awaitObligationDrains(Date.now() + 200),
				'shutdown saw nothing in flight between two rows of a replay',
			).toBe(1);
			await holder.release();
			released = true;
			expect((await replay).replayed).toBeGreaterThanOrEqual(2);
			expect(await awaitObligationDrains(Date.now() + 10_000)).toBe(0);
		} finally {
			if (!released) await holder.release();
		}
		expect(await taskById(second)).toBeUndefined();
	}, 60_000);

	test('a stop that begins inside a group loads NO further page of it (the flag is asked between pages)', async () => {
		// INDEPENDENT of ambient rows (fourth review #5): another file's leftover
		// obligation below these ids may replay first — the stop is keyed on THIS
		// group's first page, and only this group's loads are judged
		const group = `gate:stop-page:${crypto.randomUUID()}`;
		const ids: number[] = [];
		for (let index = 0; index <= REPLAY_PAGE; index += 1) {
			ids.push(await plantRecomputeTask(T58, { group, selfRecompute: [] }));
		}
		const own = new Set(ids);
		const spy = spyOn(store, 'loadPendingTasks');
		const ownLoads = (): (readonly number[])[] =>
			spy.mock.calls.map((call) => call[0]).filter((page) => page.some((id) => own.has(id)));
		let loads: (readonly number[])[] = [];
		let outcome: ObligationReplayOutcome | undefined;
		try {
			// the stop begins once THIS group's first page has been loaded
			outcome = await replayPendingObligations(ids.at(-1) as number, () => ownLoads().length >= 1);
			loads = ownLoads().map((page) => [...page]);
		} finally {
			spy.mockRestore();
		}
		// exactly one load of this group, its FIRST page: the stop fell BETWEEN its pages
		expect(loads, 'a page of the group was loaded after the stop began').toEqual([
			ids.slice(0, REPLAY_PAGE),
		]);
		expect(outcome?.stopped).toBeGreaterThanOrEqual(REPLAY_PAGE + 1);
		const left = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${PENDING_TASK_TABLE}"
			  WHERE section_tipo = 'dd1604' AND section_id = ANY($1::int[])
			    AND string->'dd1608'->0->>'value' = 'pending'
			    AND (number->'dd1612'->0->>'value')::int = 0`,
			[ids],
		)) as { n: number }[];
		expect(left[0]?.n, 'a row of the stopped group was claimed or drained').toBe(ids.length);
		for (const id of ids) await deletePendingTask(id);
	}, 120_000);
});

describe("K: ONE writer, at run time — every matrix_write door refuses matrix_pending_task without the store's capability", () => {
	/** The whole row (or undefined) + the table's row count: "nothing written" is measured. */
	async function snapshot(id: number): Promise<{ row: unknown; count: number }> {
		const rows = (await sql.unsafe(
			`SELECT to_jsonb(t) AS row FROM "${PENDING_TASK_TABLE}" t WHERE section_tipo = 'dd1604' AND section_id = $1`,
			[id],
		)) as { row: unknown }[];
		const counted = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${PENDING_TASK_TABLE}"`,
		)) as { n: number }[];
		return { row: rows[0]?.row, count: counted[0]?.n ?? -1 };
	}

	const T = PENDING_TASK_TABLE;
	const OWNER = 'src/core/section_record/pending_task_store.ts';
	/** Every door of matrix_write that takes a table — called as a module that is NOT the store. */
	const doors = (id: number, token?: symbol): [string, () => Promise<unknown>][] => [
		['updateMatrixRecord', () => updateMatrixRecord(T, 'dd1604', id, { misc: {} })],
		[
			'updateMatrixKeyData',
			() => updateMatrixKeyData(T, 'dd1604', id, 'string', 'dd1608', [{ value: 'failed' }]),
		],
		[
			'updateMatrixKeysData',
			() =>
				updateMatrixKeysData(
					T,
					'dd1604',
					id,
					[{ column: 'string', key: 'dd1608', value: [{ value: 'failed' }] }],
					token,
				),
		],
		['readMatrixKeyForUpdate', () => readMatrixKeyForUpdate(T, 'dd1604', id, 'string', 'dd1608')],
		['readMatrixKeyForShare', () => readMatrixKeyForShare(T, 'dd1604', id, 'string', 'dd1608')],
		[
			'lockMatrixRowsForUpdate',
			() => lockMatrixRowsForUpdate([{ table: T, sectionTipo: 'dd1604', sectionId: id }]),
		],
		[
			'lockMatrixRowsForKeyShare',
			() => lockMatrixRowsForKeyShare([{ table: T, sectionTipo: 'dd1604', sectionId: id }]),
		],
		['allocateComponentItemId', () => allocateComponentItemId(T, 'dd1604', id, 'dd1608')],
		[
			'absorbComponentItemIds',
			() => absorbComponentItemIds(T, 'dd1604', id, 'dd1608', [{ id: 99 }]),
		],
		['insertMatrixRecordWithCounter', () => insertMatrixRecordWithCounter(T, 'dd1604', {})],
		[
			'insertMatrixRecordWithExplicitId',
			() => insertMatrixRecordWithExplicitId(T, 'dd1604', id + 1_000_000, {}),
		],
		[
			'insertMatrixRecordIfAbsent',
			() => insertMatrixRecordIfAbsent(T, 'dd1604', id + 1_000_001, {}),
		],
		[
			'appendMatrixKeyItems',
			() => appendMatrixKeyItems(T, 'dd1604', id, 'string', 'dd1608', [{ value: 'x' }]),
		],
		[
			'insertMatrixRowSequenceId',
			() => insertMatrixRowSequenceId(T, 'dd1604', { string: { dd1608: [] } }, token),
		],
		[
			'pruneMatrixEventRowsByAge',
			() => pruneMatrixEventRowsByAge(T, '2999-01-01T00:00:00Z', { apply: true } as never),
		],
		['deleteMatrixRecord', () => deleteMatrixRecord(T, 'dd1604', id, token)],
	];
	/** The doors whose signature carries a capability (the store's three). */
	const CAPABLE = ['updateMatrixKeysData', 'insertMatrixRowSequenceId', 'deleteMatrixRecord'];

	test("the door list is TOTAL and DERIVED: the table-taking exports, the capable doors, the exemptions — all read off matrix_write's parsed source", () => {
		const source = readFileSync(
			join(import.meta.dir, '..', '..', 'src', 'core', 'db', 'matrix_write.ts'),
			'utf8',
		);
		const NOT_A_TABLE_DOOR = new Set([
			'MATRIX_COPY_COLUMNS',
			'SEQUENCE_ID_MATRIX_TABLES',
			'AGE_PRUNABLE_MATRIX_TABLES',
			'counterTableFor', // pure name derivation
			'counterFloorExpression', // pure SQL fragment
			'appendMatrixUpdateRow', // fixed table matrix_updates, no table argument
			'asRawJsonText', // json_codec marker
			'registerTableWriteCapability', // judged by its own legs
		]);
		const signatures = exportedSignatures(source);
		const exported = moduleRuntimeExports(source);
		const listed = doors(1).map(([name]) => name);
		// FLOOR the derivation itself: it sees every name this gate calls or exempts
		for (const name of [...listed, ...NOT_A_TABLE_DOOR]) {
			expect(exported, `the derived export list lost '${name}'`).toContain(name);
		}
		// every export is a called door or a reasoned exemption, never neither
		expect(
			exported.filter((name) => !NOT_A_TABLE_DOOR.has(name) && !listed.includes(name)),
			'a matrix_write export this gate does not call',
		).toEqual([]);
		// the table-taking functions, read off their PARAMETERS, are exactly the called doors
		const takesTable = [...signatures]
			.filter(([, signature]) => signature.takesTable)
			.map(([name]) => name);
		expect(new Set(takesTable), 'table-taking exports ≠ the doors this gate calls').toEqual(
			new Set(listed),
		);
		// an exemption is never a door (async + a table parameter): a stale one is red here
		for (const name of NOT_A_TABLE_DOOR) {
			expect(signatures.get(name)?.takesTable ?? false, `exempt '${name}' is a door`).toBe(false);
		}
		// the capable doors, read off `capability?: symbol`, are exactly the hand list
		expect(
			new Set([...signatures].filter(([, signature]) => signature.capable).map(([name]) => name)),
			'the doors declaring a capability parameter ≠ CAPABLE',
		).toEqual(new Set(CAPABLE));
		expect(listed.length).toBeGreaterThanOrEqual(16);
		// the reader is not blind: a synthetic table door and a capable door are seen
		const synthetic = exportedSignatures(
			'export async function zzDoor(tableName: string, id: number, capability?: symbol): Promise<void> {}\nexport function zzPure(tableName: string): string { return tableName; }\nexport async function zzRows(rows: readonly MatrixRowRef[]): Promise<void> {}',
		);
		expect(synthetic.get('zzDoor')).toEqual({ takesTable: true, capable: true });
		expect(synthetic.get('zzPure')).toEqual({ takesTable: false, capable: false });
		expect(synthetic.get('zzRows')).toEqual({ takesTable: true, capable: false });
	});

	test('BEFORE the store loads (a child that imports ONLY matrix_write): every capable door refuses — no token, explicit undefined — nothing registered, nothing written', async () => {
		const id = await plantRecomputeTask(T58);
		const before = await snapshot(id);
		expect(before.row, 'FLOOR: the planted row').toBeDefined();
		const child = await driver.run(
			'pre_store_doors.ts',
			`
const mw = await import(${repoModule('src/core/db/matrix_write.ts')});
const { withTransaction } = await import(${repoModule('src/core/db/postgres.ts')});
const T = ${JSON.stringify(T)};
const id = ${id};
const calls = {
	updateMatrixKeysData: (...extra) => mw.updateMatrixKeysData(T, 'dd1604', id, [{ column: 'string', key: 'dd1608', value: [{ value: 'failed' }] }], ...extra),
	insertMatrixRowSequenceId: (...extra) => mw.insertMatrixRowSequenceId(T, 'dd1604', { string: { dd1608: [] } }, ...extra),
	deleteMatrixRecord: (...extra) => mw.deleteMatrixRecord(T, 'dd1604', id, ...extra),
};
const refusals = [];
for (const [door, run] of Object.entries(calls)) {
	for (const [mode, extra] of [['omitted', []], ['explicit undefined', [undefined]]]) {
		try {
			await withTransaction(() => run(...extra));
			refusals.push({ door, mode, landed: true });
		} catch (error) {
			refusals.push({ door, mode, code: error?.code, message: String(error?.message), coordinates: error?.coordinates });
		}
	}
}
// nothing was registered in this process: the store never loaded
let registrable = false;
try { mw.registerTableWriteCapability(T, Symbol('probe')); registrable = true; } catch {}
console.log('RESULT ' + JSON.stringify({ refusals, registrable }));
process.exit(0);
`,
			{},
		);
		const result = driverResult<{
			refusals: {
				door: string;
				mode: string;
				landed?: boolean;
				code?: string;
				message?: string;
				coordinates?: Record<string, unknown>;
			}[];
			registrable: boolean;
		}>(child.stdout, child.stderr);
		expect(result.registrable, 'FLOOR: the child had no capability registered').toBe(true);
		expect(result.refusals).toHaveLength(CAPABLE.length * 2);
		for (const refusal of result.refusals) {
			const label = `${refusal.door} (${refusal.mode})`;
			expect(refusal.landed, `${label} landed before the store loaded`).toBeUndefined();
			expect(refusal.code, label).toBe('internal.invariant');
			expect(refusal.message, label).toContain(OWNER);
			expect(refusal.coordinates, label).toMatchObject({
				table: T,
				door: refusal.door,
				owner: OWNER,
			});
		}
		expect(await snapshot(id), 'a pre-load door call wrote').toEqual(before);
		await deletePendingTask(id);
	}, 60_000);

	test('an IMPOSTOR that registers first makes the store fail to load — loudly', async () => {
		const child = await driver.run(
			'impostor_first.ts',
			`
const mw = await import(${repoModule('src/core/db/matrix_write.ts')});
mw.registerTableWriteCapability(${JSON.stringify(T)}, Symbol());
let outcome;
try {
	await import(${repoModule('src/core/section_record/pending_task_store.ts')});
	outcome = { loaded: true };
} catch (error) {
	outcome = { loaded: false, code: error?.code, message: String(error?.message) };
}
console.log('RESULT ' + JSON.stringify(outcome));
process.exit(0);
`,
			{},
		);
		const outcome = driverResult<{ loaded: boolean; code?: string; message?: string }>(
			child.stdout,
			child.stderr,
		);
		expect(outcome.loaded, 'the store loaded under an impostor capability').toBe(false);
		expect(outcome.code).toBe('internal.invariant');
		expect(outcome.message).toContain('already has its capability');
	}, 60_000);

	test('the raw-SQL update transforms never rewrite the guarded table: move_lang leaves a pending row, move_to_table refuses it', async () => {
		const id = await plantRecomputeTask(T58);
		const r = await newRef();
		const KEY = 'zzx9';
		const plant = `UPDATE "%s" SET misc = COALESCE(misc, '{}'::jsonb) || jsonb_build_object('${KEY}', jsonb_build_object('lg-zzf', '"probe"'::jsonb)) WHERE section_tipo = $1 AND section_id = $2`;
		await sql.unsafe(plant.replace('%s', T), ['dd1604', id]);
		await sql.unsafe(plant.replace('%s', TABLE), [REF_SECTION, r]);
		const before = await snapshot(id);
		const keysOf = async (table: string, tipo: string, sectionId: number) =>
			(
				(await sql.unsafe(
					`SELECT misc->'${KEY}' AS v FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
					[tipo, sectionId],
				)) as { v: unknown }[]
			)[0]?.v;
		try {
			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: KEY, from_lang: 'lg-zzf', to_lang: 'lg-zzt' }],
				recorder,
			);
			// FLOOR: the transform ran — the ordinary record was re-keyed
			expect(await keysOf(TABLE, REF_SECTION, r)).toEqual({ 'lg-zzt': 'probe' });
			expect(await snapshot(id), 'move_lang rewrote a dd1604 row').toEqual(before);
			const moves = new TransformRecorder(false);
			for (const item of [
				{ source_section: 'dd1604', source_table: T, target_table: TABLE },
				{ source_section: REF_SECTION, source_table: TABLE, target_table: T },
			]) {
				await executeMoveToTable([item], moves);
			}
			expect(moves.errors, 'move_to_table took the guarded table').toHaveLength(2);
			expect(await snapshot(id)).toEqual(before);
		} finally {
			await sql.unsafe(
				`UPDATE "${TABLE}" SET misc = misc - '${KEY}' WHERE section_tipo = $1 AND section_id = $2`,
				[REF_SECTION, r],
			);
			await deletePendingTask(id);
		}
		expect(BULK_WRITABLE_MATRIX_TABLES).not.toContain(T);
		expect(
			MATRIX_TABLE_ALLOWLIST,
			'FLOOR: the table is still an addressable matrix table',
		).toContain(T);
	}, 60_000);

	test('no token, or a FORGED Symbol of the same description: refused, typed, naming the store — nothing written', async () => {
		const id = await plantRecomputeTask(T58);
		const before = await snapshot(id);
		expect(before.row, 'FLOOR: the planted row').toBeDefined();
		const forged = Symbol('matrix_pending_task write capability');
		for (const [label, token] of [
			['no token', undefined],
			['forged', forged],
		] as [string, symbol | undefined][]) {
			for (const [door, run] of doors(id, token)) {
				if (label === 'forged' && !CAPABLE.includes(door)) continue;
				let refusal: unknown;
				await withTransaction(run).catch((error: unknown) => {
					refusal = error;
				});
				expect(refusal, `${label}: ${door} was not refused`).toBeInstanceOf(DedaloError);
				expect((refusal as DedaloError).code, `${label}: ${door}`).toBe('internal.invariant');
				const counterLane = door.startsWith('insertMatrixRecord');
				const allowlisted = door === 'pruneMatrixEventRowsByAge';
				if (!counterLane && !allowlisted) {
					expect((refusal as DedaloError).message, `${label}: ${door}`).toContain(OWNER);
					expect((refusal as DedaloError).coordinates, `${label}: ${door}`).toMatchObject({
						table: T,
						door: door === 'updateMatrixKeyData' ? 'updateMatrixKeysData' : expect.any(String),
						owner: OWNER,
					});
				}
				expect(await snapshot(id), `${label}: ${door} wrote`).toEqual(before);
			}
		}
		await deletePendingTask(id);
	}, 60_000);

	test('a second registration is refused (a module that is not the store can never install its own)', () => {
		const attempt = (): void =>
			registerTableWriteCapability(T, Symbol('matrix_pending_task write capability'));
		expect(attempt).toThrow('already has its capability');
		expect(() => registerTableWriteCapability('matrix_test', Symbol('x'))).toThrow(
			'is not a capability-guarded table',
		);
	});

	test('through the STORE every write lands: insert, claim, failure, delete', async () => {
		const id = await plantRecomputeTask(T58);
		expect((await taskById(id))?.state).toBe('pending');
		await markPendingTaskRunning(id, 1, new Date());
		expect(await taskById(id)).toMatchObject({ state: 'running', attempts: 1 });
		expect(await deletePendingTask(id)).toBe(true);
		expect(await taskById(id)).toBeUndefined();
	}, 60_000);
});

describe('E: no dd1604 id through matrix_counter (consultation-only, sequence-only)', () => {
	test('every counter / explicit-id door refuses the sequence table', async () => {
		for (const [door, run] of [
			[
				'insertMatrixRecordWithCounter',
				() => insertMatrixRecordWithCounter(PENDING_TASK_TABLE, 'dd1604', {}),
			],
			[
				'insertMatrixRecordWithExplicitId',
				() => insertMatrixRecordWithExplicitId(PENDING_TASK_TABLE, 'dd1604', 900_001, {}),
			],
			[
				'insertMatrixRecordIfAbsent',
				() => insertMatrixRecordIfAbsent(PENDING_TASK_TABLE, 'dd1604', 900_002, {}),
			],
		] as [string, () => Promise<unknown>][]) {
			await expect(withTransaction(run), door).rejects.toThrow(
				'allocates its section_id from its own sequence',
			);
		}
	});

	test('every user door refuses dd1604; no matrix_counter row exists for it', async () => {
		const id = await plantRecomputeTask(T58);
		const before = await taskById(id);
		expect(before?.state, 'FLOOR: the planted row').toBe('pending');
		await expect(createSectionRecord('dd1604', USER_ID)).rejects.toThrow('consultation-only');
		await expect(duplicateSectionRecord('dd1604', id, USER_ID)).rejects.toThrow(
			'consultation-only',
		);
		await expect(deleteSectionRecord('dd1604', id, USER_ID)).rejects.toThrow('consultation-only');
		const saved = await saveComponentData({
			componentTipo: 'dd1608',
			sectionTipo: 'dd1604',
			sectionId: id,
			lang: 'lg-nolan',
			userId: USER_ID,
			changedData: [{ action: 'set_data', id: null, value: [{ value: 'failed' }] }] as never,
		}).catch((error: unknown) => ({ ok: false, message: String(error) }));
		expect(saved.ok).toBe(false);
		// the save door's read-only-section refusal (consultation-only sections), not a shape / permission one
		expect(saved.message ?? '', 'the save refused for another reason').toContain(
			"Illegal save to read-only section 'dd1604'",
		);
		expect(await taskById(id), 'a refused door changed the row').toEqual(before);
		const counters = (await sql.unsafe(
			"SELECT count(*)::int AS n FROM matrix_counter WHERE tipo = 'dd1604'",
		)) as { n: number }[];
		expect(counters[0]?.n, 'a dd1604 id was allocated through matrix_counter').toBe(0);
	}, 60_000);
});

describe('G: what a row stores, and the settle / inline edges', () => {
	test('a stored change holds ADDRESSES and the verdict — never a value (a dd1604 reader sees no content)', async () => {
		const locator = {
			type: 'dd151',
			section_tipo: 'zzx1',
			section_id: 7,
			from_component_tipo: 'zzx2',
			tag_id: '3',
			label: 'durable_obligation secret label',
		};
		const changed = await storedChangeOf({
			tipo: 'zzx3',
			saved: [{ id: 1, lang: 'lg-spa', value: 'durable_obligation secret after' }, locator],
			removed: [],
			before: [{ id: 1, lang: 'lg-spa', value: 'durable_obligation secret before' }],
		});
		expect(changed).toEqual({
			tipo: 'zzx3',
			saved: [{ type: 'dd151', section_tipo: 'zzx1', section_id: 7, from_component_tipo: 'zzx2' }],
			removed: [],
			unchanged: false,
		});
		expect(JSON.stringify(changed)).not.toContain('secret');
		const same = [{ id: 1, lang: 'lg-spa', value: 'durable_obligation secret' }];
		expect(
			(await storedChangeOf({ tipo: 'zzx3', saved: same, removed: [], before: same })).unchanged,
			'an unchanged literal re-save lost its verdict',
		).toBe(true);
	});

	test('a clean drain whose row cannot be deleted counts UNSETTLED, not replayed; the row stays', async () => {
		const id = await plantRecomputeTask(T58);
		const spy = spyOn(store, 'deletePendingTask').mockImplementation(async () => {
			throw new Error('durable_obligation: injected delete failure');
		});
		let outcome: Awaited<ReturnType<typeof replayPendingObligations>>;
		let deletes = 0;
		try {
			outcome = await replayPendingObligations(id);
			deletes = spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
		expect(deletes, 'FLOOR: the delete was attempted').toBeGreaterThanOrEqual(1);
		expect(outcome.unsettled).toBeGreaterThanOrEqual(1);
		expect(outcome.replayed, 'an unsettled row was counted replayed').toBe(0);
		expect((await taskById(id))?.state).toBe('running');
	}, 60_000);

	test('an INLINE write (no transaction) whose row cannot be written still drains in memory, counted, never thrown', async () => {
		const r = await newRef();
		await saveIndexer(r, [T58]);
		await plantMirrorDrift(T58, r);
		expect(await mirrorOf(T58)).not.toContain(r); // FLOOR
		const unrecorded = getCounters().observers_obligation_unrecorded ?? 0;
		const spy = spyOn(store, 'insertPendingTask').mockImplementation(missingTable);
		let inserts = 0;
		try {
			await enqueueObservedChange(
				{ table: TABLE, sectionTipo: TERM_SECTION, sectionId: T58 },
				{ kind: 'recompute', slots: [MIRROR], actor: USER_ID },
			);
			inserts = spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
		expect(inserts, 'FLOOR: the insert was attempted').toBe(1);
		expect(await mirrorOf(T58), 'the committed write lost its propagation').toContain(r);
		expect((getCounters().observers_obligation_unrecorded ?? 0) - unrecorded).toBe(1);
	}, 60_000);

	test('a TRANSACTIONAL save whose row cannot be written (0016 missing) REFUSES: no value, no row, nothing counted unrecorded', async () => {
		const r = await newRef();
		const unrecorded = getCounters().observers_obligation_unrecorded ?? 0;
		const spy = spyOn(store, 'insertPendingTask').mockImplementation(missingTable);
		let inserts = 0;
		let refusal = '';
		try {
			const result = await saveComponentData({
				componentTipo: INDEXER,
				sectionTipo: REF_SECTION,
				sectionId: r,
				lang: 'lg-nolan',
				userId: USER_ID,
				changedData: [{ action: 'set_data', id: null, value: [indexerLocator(T58)] }] as never,
			}).catch((error: Error) => ({ ok: false, message: error.message }));
			refusal = result.ok ? '' : String(result.message);
			inserts = spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
		expect(inserts, 'FLOOR: the insert was attempted').toBe(1);
		expect(refusal, 'the save committed a write whose obligation was never recorded').toContain(
			'0016',
		);
		const [row] = (await sql.unsafe(
			`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[REF_SECTION, r, INDEXER],
		)) as { value: unknown }[];
		expect(row?.value ?? null, 'the refused save left its value').toBeNull();
		expect(await mirrorOf(T58)).not.toContain(r);
		expect((getCounters().observers_obligation_unrecorded ?? 0) - unrecorded).toBe(0);
	}, 60_000);
});

describe('J: the store REFUSES a database 0016 has not reached (the real insert, no stub)', () => {
	test('insertPendingTask on a missing table throws internal.invariant naming the table + 0016; the rename rolled back', async () => {
		const refusal = realMissingTable as DedaloError;
		expect(refusal, `not a DedaloError: ${String(refusal)}`).toBeInstanceOf(DedaloError);
		expect(refusal.code).toBe('internal.invariant');
		expect(refusal.coordinates).toEqual({
			table: PENDING_TASK_TABLE,
			migration: '0016_matrix_pending_task.sql',
		});
		expect(refusal.message).toContain('0016_matrix_pending_task.sql');
		// FLOOR: the table is back under its name, and the same insert now writes
		const id = await plantRecomputeTask(T58);
		expect(await taskById(id)).toMatchObject({ state: 'pending', attempts: 0 });
		await deletePendingTask(id);
	}, 60_000);
});

describe('I: a replay marks the WHOLE group before its first drain (paging never splits the marks)', () => {
	/** The term's modified date (dd201) as stored. */
	async function modifiedOf(term: number): Promise<unknown> {
		const rows = (await sql.unsafe(
			`SELECT date->'dd201' AS stamp FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[TERM_SECTION, term],
		)) as { stamp: unknown }[];
		return rows[0]?.stamp ?? null;
	}

	const OLD_STAMP = [
		{
			id: 1,
			start: { day: 1, hour: 0, time: 64_281_600_000, year: 2000, month: 1, minute: 0, second: 0 },
		},
	];

	/**
	 * One group of REPLAY_PAGE + 1 rows: row 1 recomputes the term's drifted
	 * MIRROR (a covered-slot write), rows 2..REPLAY_PAGE are no-op entries, the
	 * LAST row (page 2) is the term's verbatim birth. `lastGroup` names the last
	 * row's group: the shared one, another one, or none at all (a payload with
	 * no `group` is not v2: listed under its own `task:<id>` key, then counted
	 * unreadable and left — it must neither mark nor break its neighbours).
	 */
	async function replayScene(lastGroup: 'shared' | 'other' | null): Promise<{
		stamp: unknown;
		repaired: boolean;
		left: number[];
		outcome: ObligationReplayOutcome;
		last: number;
	}> {
		// the earlier legs' rows on these records (an unsettled `running` one among them) would
		// replay FIRST, in their own groups, and stamp the term
		await sweepFixtureTasks();
		const r = await newRef();
		await saveIndexer(r, [T58]);
		await plantMirrorDrift(T58, r);
		await sql.unsafe(
			`UPDATE "${TABLE}" SET date = jsonb_set(COALESCE(date, '{}'::jsonb), '{dd201}', $3::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[TERM_SECTION, T58, JSON.stringify(OLD_STAMP)],
		);
		const group = `gate:paged:${crypto.randomUUID()}`;
		const ids = [await plantRecomputeTask(T58, { group })];
		for (let index = 1; index < REPLAY_PAGE; index += 1) {
			ids.push(await plantRecomputeTask(T58, { group, selfRecompute: [] }));
		}
		const last = await plantRecomputeTask(T58, {
			selfRecompute: [],
			verbatim: true,
			group: lastGroup === 'other' ? `${group}:other` : group,
		});
		if (lastGroup === null) {
			await sql.unsafe(
				`UPDATE "${PENDING_TASK_TABLE}" SET misc = misc #- '{dd1611,0,value,group}'
				  WHERE section_tipo = 'dd1604' AND section_id = $1`,
				[last],
			);
		}
		ids.push(last);
		expect(ids.length).toBe(REPLAY_PAGE + 1);
		const outcome = await replayPendingObligations(last);
		const left: number[] = [];
		for (const id of ids) if ((await taskById(id)) !== undefined) left.push(id);
		return {
			stamp: await modifiedOf(T58),
			repaired: (await mirrorOf(T58)).includes(r),
			left,
			outcome,
			last,
		};
	}

	test('a verbatim birth on the LAST page keeps a first-page covered-slot recompute unstamped', async () => {
		const scene = await replayScene('shared');
		expect(scene.left, 'rows of the group were not replayed').toEqual([]);
		expect(scene.repaired, 'the first-page recompute did not write — the leg is vacuous').toBe(
			true,
		);
		expect(
			scene.stamp,
			'page 1 drained before page 2 marked the verbatim birth: the recompute stamped a verbatim undelete',
		).toEqual(OLD_STAMP);
	}, 180_000);

	test('FLOOR: the verbatim birth in ANOTHER group does not cover the recompute — it stamps', async () => {
		const scene = await replayScene('other');
		expect(scene.left).toEqual([]);
		expect(scene.repaired).toBe(true);
		expect(scene.stamp, 'the floor is vacuous: the recompute never stamps').not.toEqual(OLD_STAMP);
	}, 180_000);

	test('no-group fallback: a row naming no group is left unreadable, marks nothing, its neighbours replay', async () => {
		const scene = await replayScene(null);
		expect(scene.outcome).toMatchObject({
			replayed: REPLAY_PAGE,
			unreadable: 1,
			failed: 0,
			unsettled: 0,
		});
		expect(scene.left, 'only the ungrouped row stays').toEqual([scene.last]);
		expect(await taskById(scene.last)).toMatchObject({ state: 'pending', attempts: 0 });
		expect(scene.repaired).toBe(true);
		expect(scene.stamp, 'an unreadable row marked the group').not.toEqual(OLD_STAMP);
		await deletePendingTask(scene.last);
	}, 180_000);
});

describe('H: THROUGH THE REAL SERVER (server.ts boot + graceful shutdown)', () => {
	const ROOT = resolve(import.meta.dir, '../..');

	async function healthy(socket: string): Promise<boolean> {
		try {
			return (await fetch('http://localhost/health', { unix: socket })).status === 200;
		} catch {
			return false;
		}
	}

	/** Read a child's pipe to the end into `sink.text` (never left full: a full pipe blocks the child). */
	async function drainPipe(
		stream: ReadableStream<Uint8Array>,
		sink: { text: string },
	): Promise<void> {
		const decoder = new TextDecoder();
		for await (const chunk of stream) sink.text += decoder.decode(chunk, { stream: true });
	}

	test('the boot replays an orphan AFTER listen; a row written after the high-water read is left alone; SIGTERM waits for the drain in flight', async () => {
		// the earlier legs' rows (a `running` unsettled one among them) would be replayed FIRST
		for (const id of planted.splice(0)) await deletePendingTask(id);
		// the orphan: a committed write whose mirror is stale, its obligation pending
		const r = await newRef();
		await saveIndexer(r, [T58]);
		await plantMirrorDrift(T58, r);
		expect(await mirrorOf(T58)).not.toContain(r); // FLOOR
		const orphan = await plantRecomputeTask(T58);
		// the mark the boot must take: the high water BEFORE it listens (nothing else writes dd1604 here)
		const expectedMark = await pendingTaskHighWater();
		expect(expectedMark).toBeGreaterThanOrEqual(orphan);
		// the drain will WAIT on the term row: shutdown has something in flight to wait for
		const holder = await holdRows([{ table: TABLE, sectionTipo: TERM_SECTION, sectionId: T58 }]);
		const scratch = mkdtempSync(join(tmpdir(), 'zzdo_')); // short: macOS caps socket paths at 104 bytes
		chmodSync(scratch, 0o700);
		const socket = join(scratch, 's.sock');
		const server = Bun.spawn([process.execPath, 'run', 'src/server.ts'], {
			cwd: ROOT,
			env: {
				...(process.env as Record<string, string>),
				SERVER_UNIX_SOCKET: socket,
				SERVER_TCP_PORT: '',
				SERVER_TCP_TLS_CERT_FILE: '',
				SERVER_TCP_TLS_KEY_FILE: '',
				SERVER_SHUTDOWN_GRACE_MS: '30000',
				DEDALO_SUPERVISED: 'true',
				DEDALO_DIFFUSION_SCHEDULER_ENABLED: 'false',
				DEDALO_MEDIA_PROCESSES_DIR: markProcessesDir(join(scratch, 'processes')),
			},
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const out = { text: '' };
		const err = { text: '' };
		const pipes = Promise.all([drainPipe(server.stdout, out), drainPipe(server.stderr, err)]);
		/** The server's own output, for every failure message of this leg. */
		const tails = () =>
			`\n--- server stdout (tail) ---\n${out.text.slice(-3000)}\n--- server stderr (tail) ---\n${err.text.slice(-3000)}`;
		let released = false;
		let late = 0;
		try {
			const deadline = Date.now() + 90_000;
			while (Date.now() < deadline && !(await healthy(socket))) {
				if (server.exitCode !== null) throw new Error(`server exited ${server.exitCode}${tails()}`);
				await Bun.sleep(100);
			}
			expect(await healthy(socket), `the server never answered /health${tails()}`).toBe(true);
			// written AFTER listen: above the mark this boot read — never this boot's orphan
			late = await plantRecomputeTask(T58);
			// the boot replay claimed the orphan and its drain waits on the held row
			expect(
				await waitUntilBlockedBy(holder.pid, 1, 60_000),
				`no replay drain waited${tails()}`,
			).toBe(true);
			expect((await taskById(orphan))?.state, tails()).toBe('running');
			// the boot's mark, as it logged it: exactly the pre-listen high water (not 0, not
			// "everything", not one read after listen)
			const logged = /observer obligation replay: dd1604 rows up to id (\d+)/.exec(out.text);
			expect(Number(logged?.[1]), `the boot logged no / another high-water mark${tails()}`).toBe(
				expectedMark,
			);
			expect(late, 'the late row is not above the mark — the leg proves nothing').toBeGreaterThan(
				expectedMark,
			);
			server.kill('SIGTERM');
			await Bun.sleep(1500); // the server is now shutting down WITH the drain in flight
			expect(server.exitCode, `shutdown did not wait for the drain in flight${tails()}`).toBeNull();
			await holder.release();
			released = true;
			const killer = setTimeout(() => server.kill('SIGKILL'), 60_000);
			const code = await server.exited;
			clearTimeout(killer);
			await pipes;
			expect(code, tails()).toBe(0);
		} finally {
			if (!released) await holder.release();
			if (server.exitCode === null) {
				server.kill('SIGKILL');
				await server.exited;
			}
			rmSync(scratch, { recursive: true, force: true });
		}
		await pipes;
		expect(
			await taskById(orphan),
			`the drain did not settle before the pool closed${tails()}`,
		).toBeUndefined();
		expect(await mirrorOf(T58), `the boot replay did not recompute the mirror${tails()}`).toContain(
			r,
		);
		const left = await taskById(late);
		expect(left?.state, 'the boot replayed a row written after its high-water read').toBe(
			'pending',
		);
		expect(left?.attempts).toBe(0);
	}, 240_000);
});

describe('F: a database lacking the table (pre-0016) migrates and works', () => {
	const PREFIX = 'dedalo_pending0016_';
	const SCRATCH = `${PREFIX}${process.pid}`;
	const admin: DbConnDescriptor = {
		database: 'postgres',
		host: config.db.host,
		port: config.db.port,
		user: config.db.user,
		password: config.db.password,
		socket: config.db.socket,
	};
	const scratch: DbConnDescriptor = { ...admin, database: SCRATCH };

	afterAll(async () => {
		await column(admin, `DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`);
	});

	/** The table's column shape (name, type, default, nullability) on a database. */
	const SHAPE_SQL = `SELECT string_agg(column_name || ':' || data_type || ':' || COALESCE(column_default, '') || ':' || is_nullable, ',' ORDER BY ordinal_position)
		FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${PENDING_TASK_TABLE}'`;
	const CONSTRAINTS_SQL = `SELECT string_agg(conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conname)
		FROM pg_constraint WHERE conrelid = 'public.${PENDING_TASK_TABLE}'::regclass`;

	test('the boot runner creates the seed shape; the store round-trips there', async () => {
		await sweepOrphanScratchDatabases(admin, PREFIX);
		await column(admin, `DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`);
		await column(admin, `CREATE DATABASE "${SCRATCH}" TEMPLATE template0 ENCODING 'UTF8'`);
		await restoreSeedRaw(scratch, SEED_DUMP_PATH);
		// PRE-0016: whatever the seed carries of the table goes, and the runner forgets the file.
		await column(scratch, `DROP TABLE IF EXISTS public.${PENDING_TASK_TABLE}`);
		await column(
			scratch,
			'DROP SEQUENCE IF EXISTS public.matrix_pending_task_id_seq, public.matrix_pending_task_section_id_seq',
		);
		// (a seed restore carries no version table: the boot runner then records every file)
		await column(
			scratch,
			"DO $pre$ BEGIN IF to_regclass('public.dedalo_ts_schema_migrations') IS NOT NULL THEN DELETE FROM dedalo_ts_schema_migrations WHERE version = '0016_matrix_pending_task.sql'; END IF; END $pre$",
		);
		expect(
			await column(scratch, `SELECT to_regclass('public.${PENDING_TASK_TABLE}') IS NULL`),
		).toEqual(['t']);

		const child = await driver.run(
			'pre_0016_boot.ts',
			`
const { runBootSchema } = await import(${repoModule('install/db/migrate.ts')});
const { sql, withTransaction } = await import(${repoModule('src/core/db/postgres.ts')});
const store = await import(${repoModule('src/core/section_record/pending_task_store.ts')});
const verdict = await runBootSchema();
const task = (now) => ({ kind: 'observer_obligation', target: { sectionTipo: 'zz1', sectionId: 1 }, payload: { v: 1 }, actor: -1, now });
const committed = await withTransaction(() => store.insertPendingTask(task(new Date())));
let undone = null;
await withTransaction(async () => {
	undone = await store.insertPendingTask(task(new Date()));
	throw new Error('rollback');
}).catch(() => undefined);
const high = await store.pendingTaskHighWater();
const listed = [...(await store.listReplayableTasks('observer_obligation', high, [])).map((row) => row.sectionId)];
const deleted = await store.deletePendingTask(committed);
const after = [...(await store.listReplayableTasks('observer_obligation', high, [])).map((row) => row.sectionId)];
console.log('RESULT ' + JSON.stringify({ state: verdict.state, applied: verdict.applied, committed, undone, listed, deleted, after: after.length }));
await sql.close?.();
process.exit(0);
`,
			{ DB_NAME: SCRATCH, DEDALO_DATABASE_CONN: SCRATCH },
		);
		const result = driverResult<{
			state: string;
			applied: string[];
			committed: number;
			undone: number;
			listed: number[];
			deleted: boolean;
			after: number;
		}>(child.stdout, child.stderr);
		expect(result.state, child.stderr).toBe('ok');
		expect(result.applied).toContain('0016_matrix_pending_task.sql');
		expect(result.listed).toEqual([result.committed]);
		expect(result.listed).not.toContain(result.undone);
		expect(result.deleted).toBe(true);
		expect(result.after).toBe(0);
		// The migrated table IS the suite database's (which the seed / 0016 built).
		const suite: DbConnDescriptor = { ...admin, database: config.db.database };
		expect(await column(scratch, SHAPE_SQL)).toEqual(await column(suite, SHAPE_SQL));
		expect(await column(scratch, CONSTRAINTS_SQL)).toEqual(await column(suite, CONSTRAINTS_SQL));
	}, 300_000);
});
