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
import { config } from '../../src/config/config.ts';
import {
	insertMatrixRecordIfAbsent,
	insertMatrixRecordWithCounter,
	insertMatrixRecordWithExplicitId,
} from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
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
	OBSERVER_OBLIGATION_KIND,
	replayPendingObligations,
} from '../../src/core/section_record/obligation_ledger.ts';
import {
	deletePendingTask,
	insertPendingTask,
	markPendingTaskRunning,
	PENDING_TASK_MAX_ATTEMPTS,
	PENDING_TASK_TABLE,
	pendingTaskHighWater,
} from '../../src/core/section_record/pending_task_store.ts';
import { currentPrincipal } from '../../src/core/security/request_context.ts';
import { childDriver, driverResult, repoModule } from '../helpers/child_driver.ts';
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

const TABLE = 'matrix_test';
const USER_ID = -1;
const T58 = 58;
const driver = childDriver('durable_obligation');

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
			v: 1,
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
	// Drain whatever an earlier run left (rows are this suite DB's own), so the
	// failure legs below only touch the rows they plant.
	await replayPendingObligations(await pendingTaskHighWater());
}, 120_000);

afterAll(async () => {
	for (const id of planted) await deletePendingTask(id);
	for (const id of (await sql.unsafe(
		`SELECT section_id FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604' AND string->'dd1609'->0->>'value' IN ($1, $2)`,
		[REF_SECTION, TERM_SECTION],
	)) as { section_id: number }[]) {
		await deletePendingTask(Number(id.section_id));
	}
	expect(await dropObserverTerm(), 'zzot residue after drop').toBe(0);
	driver.dispose();
}, 120_000);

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
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(
			async (...args: Parameters<typeof original>) => {
				await Bun.sleep(400);
				return original(...args);
			},
		);
		try {
			const tight = await plantRecomputeTask(T58);
			const slowA = replayPendingObligations(tight);
			await Bun.sleep(50);
			expect(
				await awaitObligationDrains(Date.now() + 10),
				'the drain in flight was not counted',
			).toBe(1);
			expect(await awaitObligationDrains(Date.now() + 10_000)).toBe(0);
			await slowA;
			expect(await taskById(tight), 'the awaited drain did not settle').toBeUndefined();
		} finally {
			spy.mockRestore();
		}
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
		expect(await taskById(id)).toBeDefined();
		const counters = (await sql.unsafe(
			"SELECT count(*)::int AS n FROM matrix_counter WHERE tipo = 'dd1604'",
		)) as { n: number }[];
		expect(counters[0]?.n, 'a dd1604 id was allocated through matrix_counter').toBe(0);
	}, 60_000);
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
const listed = (await store.listReplayablePendingTasks('observer_obligation', high)).map((row) => row.sectionId);
const deleted = await store.deletePendingTask(committed);
const after = await store.listReplayablePendingTasks('observer_obligation', high);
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
