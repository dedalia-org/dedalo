/**
 * RAG DRAIN CLI — importable, and its two database-free exits pinned (GATE-41
 * residue: `src/ai/rag/cli/rag_drain.ts` was a production entrypoint that ran
 * an UNGUARDED top-level `main()` + `process.exit`, so importing it executed
 * it — which is why no test loaded it and `production_entrypoint_coverage_tripwire`
 * reported it. The body now lives in `runRagDrainCli(args)` behind
 * `if (import.meta.main)`.)
 *
 * HERMETIC by construction, ONE leg excepted: the exit legs never reach
 * Postgres — the RAG switch is read BEFORE the arguments, a usage error is
 * answered BEFORE `ensureRagQueueTable()`, and the --reindex exit code is driven
 * through the CLI's injected seams. The real-queue leg (markers land in
 * rag_index_queue) is DB-tier: `test.if(DB_READY)`, skipped on the hermetic tier. The order is the contract here (a cron line on an
 * install with RAG off must exit 0 without a database round-trip), and it is
 * what a closed DB_PORT measures: with the order swapped this file reds under
 * `DB_PORT=1`, and only there — a connected suite would not notice.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import {
	enqueueSectionReindex,
	parseDrainArguments,
	runRagDrainCli,
} from '../../src/ai/rag/cli/rag_drain.ts';
import { buildRagQueue, ensureRagQueueTable, RagQueue } from '../../src/ai/rag/queue.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const savedRagEnabled = process.env.DEDALO_RAG_ENABLED;
afterEach(() => {
	// assigning undefined would leave the string 'undefined' in process.env
	if (savedRagEnabled === undefined) delete process.env.DEDALO_RAG_ENABLED;
	else process.env.DEDALO_RAG_ENABLED = savedRagEnabled;
});

describe('parseDrainArguments', () => {
	test('no arguments → batch 100, no reconcile', () => {
		expect(parseDrainArguments([])).toEqual({
			kind: 'run',
			batch: 100,
			reconcileSectionTipo: null,
			reindexSectionTipo: null,
		});
	});

	test('a bare batch, and a batch after --reconcile <tipo>', () => {
		expect(parseDrainArguments(['25'])).toEqual({
			kind: 'run',
			batch: 25,
			reconcileSectionTipo: null,
			reindexSectionTipo: null,
		});
		expect(parseDrainArguments(['--reconcile', 'test3', '7'])).toEqual({
			kind: 'run',
			batch: 7,
			reconcileSectionTipo: 'test3',
			reindexSectionTipo: null,
		});
		expect(parseDrainArguments(['7', '--reconcile', 'test3'])).toEqual({
			kind: 'run',
			batch: 7,
			reconcileSectionTipo: 'test3',
			reindexSectionTipo: null,
		});
	});

	test('a non-numeric batch falls back to 100', () => {
		expect(parseDrainArguments(['lots'])).toEqual({
			kind: 'run',
			batch: 100,
			reconcileSectionTipo: null,
			reindexSectionTipo: null,
		});
	});

	test('--reconcile without a section tipo (bare, or followed by a flag) is the usage error', () => {
		expect(parseDrainArguments(['--reconcile'])).toEqual({
			kind: 'usage_error',
			message: '--reconcile requires a <section_tipo> argument',
		});
		expect(parseDrainArguments(['--reconcile', '--other'])).toEqual({
			kind: 'usage_error',
			message: '--reconcile requires a <section_tipo> argument',
		});
	});
});

describe('--reindex <section_tipo> (RCY-087 follow-up): every record of the section is re-queued', () => {
	test('parsed beside --reconcile and a batch; bare or followed by a flag is the usage error', () => {
		expect(parseDrainArguments(['--reindex', 'test3', '9'])).toEqual({
			kind: 'run',
			batch: 9,
			reconcileSectionTipo: null,
			reindexSectionTipo: 'test3',
		});
		expect(parseDrainArguments(['--reconcile', 'test2', '--reindex', 'test3'])).toEqual({
			kind: 'run',
			batch: 100,
			reconcileSectionTipo: 'test2',
			reindexSectionTipo: 'test3',
		});
		for (const args of [['--reindex'], ['--reindex', '--reconcile', 'test3']]) {
			expect(parseDrainArguments(args)).toEqual({
				kind: 'usage_error',
				message: '--reindex requires a <section_tipo> argument',
			});
		}
	});

	test('one index marker per record id of the section — re-embedding what is already stored', async () => {
		const enqueued: Array<{ sectionTipo: string; sectionId: number; op: string }> = [];
		const queue = {
			enqueueOrThrow: async (locator: { sectionTipo: string; sectionId: number }, op = 'index') => {
				enqueued.push({ ...locator, op });
				return true;
			},
		};
		const outcome = await enqueueSectionReindex(queue, 'test3', async (tipo) =>
			tipo === 'test3' ? [1, 2, 7] : [],
		);
		expect(outcome).toEqual({ records: 3, queued: 3, failed: 0 });
		expect(enqueued).toEqual([
			{ sectionTipo: 'test3', sectionId: 1, op: 'index' },
			{ sectionTipo: 'test3', sectionId: 2, op: 'index' },
			{ sectionTipo: 'test3', sectionId: 7, op: 'index' },
		]);
	});

	test('a marker that failed to write is reported as NOT queued (never the id count)', async () => {
		const queue = {
			enqueueOrThrow: async (locator: { sectionTipo: string; sectionId: number }) => {
				if (locator.sectionId === 2) throw new Error('queue table unavailable');
				return true;
			},
		};
		const outcome = await enqueueSectionReindex(queue, 'test3', async () => [1, 2, 7]);
		expect(outcome).toEqual({ records: 3, queued: 2, failed: 1 });
	});

	test('a marker the queue did NOT write (no addressable record) is not counted as queued (P2-9)', async () => {
		const queue = {
			enqueueOrThrow: async (locator: { sectionTipo: string; sectionId: number }) =>
				locator.sectionId >= 1,
		};
		const outcome = await enqueueSectionReindex(queue, 'test3', async () => [0, 2, 7]);
		expect(outcome).toEqual({ records: 3, queued: 2, failed: 0 });
	});

	test.if(DB_READY)(
		'DB tier — the production queue: markers really land in rag_index_queue, and a failed write rejects',
		async () => {
			await assertTestDatabase('rag_drain_cli_native');
			await ensureRagQueueTable();
			const ids = [946791, 946792];
			const clear = () =>
				sql.unsafe(
					'DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
					['test3', ids],
				);
			await clear();
			try {
				const outcome = await enqueueSectionReindex(buildRagQueue(), 'test3', async () => ids);
				expect(outcome).toEqual({ records: 2, queued: 2, failed: 0 });
				const rows = (await sql.unsafe(
					'SELECT section_id, op FROM rag_index_queue WHERE section_tipo = $1 AND section_id = ANY($2::int[]) ORDER BY section_id',
					['test3', ids],
				)) as Array<{ section_id: number; op: string }>;
				expect(rows.map((row) => [Number(row.section_id), row.op])).toEqual([
					[946791, 'index'],
					[946792, 'index'],
				]);
				// enqueueOrThrow is the loud twin: a write the DB refuses rejects.
				const broken = new RagQueue({
					query: async () => {
						throw new Error('refused');
					},
				} as never);
				await expect(broken.enqueueOrThrow({ sectionTipo: 'test3', sectionId: 1 })).rejects.toThrow(
					'refused',
				);
				// …and a locator that addresses no record writes nothing and SAYS so (P2-9).
				expect(await broken.enqueueOrThrow({ sectionTipo: 'test3', sectionId: 0 })).toBe(false);
				await broken.enqueue({ sectionTipo: 'test3', sectionId: 1 }); // the save-path twin never throws
			} finally {
				await clear();
			}
		},
	);
});

describe('runRagDrainCli — the database-free exits', () => {
	test('RAG disabled → exit 0 without touching the queue table (whatever the arguments)', async () => {
		process.env.DEDALO_RAG_ENABLED = 'false';
		expect(await runRagDrainCli([])).toBe(0);
		expect(await runRagDrainCli(['--reconcile'])).toBe(0);
	});

	test('RAG enabled + usage error → exit 1 BEFORE any database access', async () => {
		process.env.DEDALO_RAG_ENABLED = 'true';
		expect(await runRagDrainCli(['--reconcile'])).toBe(1);
	});

	// --reindex: a marker that could not be written is the RUN's outcome — exit 1,
	// so a script sees the shortfall; all queued → exit 0. Driven through the seams.
	for (const [name, failing, code] of [
		['every marker queued → exit 0', null, 0],
		['one marker NOT written → exit 1', 2, 1],
	] as const) {
		test(`--reindex: ${name}`, async () => {
			process.env.DEDALO_RAG_ENABLED = 'true';
			let drained = 0;
			const exit = await runRagDrainCli(['--reindex', 'test3'], {
				ensureTable: async () => {},
				queue: () => ({
					enqueue: async () => {},
					enqueueOrThrow: async (locator) => {
						if (locator.sectionId === failing) throw new Error('queue table unavailable');
						return true;
					},
					drain: async () => {
						drained++;
						return { ranSingleFlight: true } as never;
					},
				}),
				sectionIds: async () => [1, 2, 7],
			});
			expect({ exit, drained }).toEqual({ exit: code, drained: 1 });
		});
	}
});
