import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { RagIndexerLike } from '../../src/ai/rag/queue.ts';
import { defaultMatrixQueryer, ensureRagQueueTable, RagQueue } from '../../src/ai/rag/queue.ts';
import type { RecordLocator } from '../../src/ai/rag/types.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	fireRagRecordEvent,
	registerRagRecordHook,
} from '../../src/core/section_record/save_event.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

/**
 * Queue mechanics + the save-hook seam against the SUITE matrix DB, Brick 3.
 * Exercises the actual `rag_index_queue` table, the advisory-lock drain on a
 * reserved connection, and the record-write → enqueue wiring.
 *
 * clean() OWNS THE WHOLE TABLE, not just this file's rows. drain() is global by
 * contract — it processes every ready marker — so a section-scoped clean left
 * `result.processed` counting whatever markers sibling gates had enqueued in the
 * same run (measured: 2 own + 10 foreign = 12). Table-wide is what makes
 * `processed === 2` a statement about the ENGINE. Safe because the suite
 * database is marked and disposable; assertTestDatabase refuses any other.
 */

const TEST_SECTION = 'test99ragqueue';

async function clean(): Promise<void> {
	await assertTestDatabase('rag_queue_integration.clean');
	await sql.unsafe('DELETE FROM rag_index_queue');
}

async function rowsFor(): Promise<{ section_id: number; op: string; attempts: number }[]> {
	return (await sql.unsafe(
		'SELECT section_id, op, attempts FROM rag_index_queue WHERE section_tipo = $1 ORDER BY section_id',
		[TEST_SECTION],
	)) as { section_id: number; op: string; attempts: number }[];
}

/** A spy indexer whose verdict is fixed; records the locators it saw. */
function spyIndexer(verdict: boolean, seen: RecordLocator[]): RagIndexerLike {
	return {
		async indexRecord(locator) {
			seen.push(locator);
			return verdict;
		},
		async deleteRecord(locator) {
			seen.push(locator);
			return verdict;
		},
	};
}

beforeAll(async () => {
	await ensureRagQueueTable();
	await clean();
});

afterAll(async () => {
	await clean();
	registerRagRecordHook(null); // don't leak the hook into other suites
	// Do NOT close the shared matrix `sql` pool (other suites use it).
});

describe('rag queue (suite rag_index_queue)', () => {
	test('enqueue → drain indexes ready markers and removes them', async () => {
		const seen: RecordLocator[] = [];
		const queue = new RagQueue(defaultMatrixQueryer()).setIndexer(spyIndexer(true, seen));

		await queue.enqueue({ sectionTipo: TEST_SECTION, sectionId: 11 }, 'index');
		await queue.enqueue({ sectionTipo: TEST_SECTION, sectionId: 12 }, 'delete');
		expect((await rowsFor()).length).toBe(2);

		const result = await queue.drain({ batch: 50 });
		expect(result.ranSingleFlight).toBe(true);
		expect(result.processed).toBe(2);
		expect((await rowsFor()).length).toBe(0);
		expect(seen.map((l) => l.sectionId).sort((a, b) => a - b)).toEqual([11, 12]);
	});

	test('a processed marker queues the records resolved through it, once, and a host queues nobody (RDA-463)', async () => {
		const at = (sectionId: number): RecordLocator => ({ sectionTipo: TEST_SECTION, sectionId });
		const seen: RecordLocator[] = [];
		// 21 is read by 22 and 23; 22 is read by 21 (a cycle), over pages of one.
		const readBy = new Map([
			[21, [22, 23]],
			[22, [21]],
		]);
		const queue = new RagQueue(defaultMatrixQueryer()).setIndexer({
			...spyIndexer(true, seen),
			dependentsOf: async (target, after) =>
				(readBy.get(target.sectionId) ?? [])
					.filter((id) => id > (after?.sectionId ?? 0))
					.slice(0, 1)
					.map(at),
		});
		await queue.enqueue(at(21), 'index');
		expect((await queue.drain({ batch: 50 })).processed).toBe(1);
		expect((await rowsFor()).map((row) => [row.section_id, row.op])).toEqual([
			[22, 'host'],
			[23, 'host'],
		]);
		expect((await queue.drain({ batch: 50 })).processed).toBe(2);
		expect(await rowsFor()).toEqual([]);
		expect(seen.map((locator) => locator.sectionId)).toEqual([21, 22, 23]);
	});

	test('a fan-out that fails keeps the marker', async () => {
		const queue = new RagQueue(defaultMatrixQueryer()).setIndexer({
			...spyIndexer(true, []),
			dependentsOf: async () => {
				throw new Error('vector store down');
			},
		});
		await queue.enqueue({ sectionTipo: TEST_SECTION, sectionId: 24 }, 'delete');
		expect((await queue.drain({ batch: 50 })).failed).toBe(1);
		expect(await rowsFor()).toEqual([{ section_id: 24, op: 'delete', attempts: 1 }]);
		await clean();
	});

	test('a failing index backs off (attempts++, marker retained)', async () => {
		await clean();
		const queue = new RagQueue(defaultMatrixQueryer()).setIndexer(spyIndexer(false, []));
		await queue.enqueue({ sectionTipo: TEST_SECTION, sectionId: 13 }, 'index');

		const result = await queue.drain({ batch: 50 });
		expect(result.processed).toBe(0);
		expect(result.failed).toBe(1);
		const rows = await rowsFor();
		expect(rows.length).toBe(1);
		expect(rows[0]!.attempts).toBe(1); // backed off, not dropped
	});

	test('the save-event hook enqueues into the real queue', async () => {
		await clean();
		const queue = new RagQueue(defaultMatrixQueryer());
		registerRagRecordHook((event) =>
			queue.enqueue({ sectionTipo: event.sectionTipo, sectionId: event.sectionId }, event.kind),
		);

		await fireRagRecordEvent({ kind: 'index', sectionTipo: TEST_SECTION, sectionId: 21 });
		await fireRagRecordEvent({ kind: 'delete', sectionTipo: TEST_SECTION, sectionId: 22 });

		const rows = await rowsFor();
		expect(rows.map((r) => r.section_id)).toEqual([21, 22]);
		expect(rows.find((r) => r.section_id === 22)!.op).toBe('delete');
	});

	/** Plant markers straight into the table (attempts, age), ready now. */
	async function plant(ids: number[], attempts: number, ageMinutes: number): Promise<void> {
		await assertTestDatabase('rag_queue_integration.plant');
		for (const id of ids) {
			await sql.unsafe(
				`INSERT INTO rag_index_queue (section_tipo, section_id, op, attempts, enqueued_at, next_attempt_at)
				VALUES ($1, $2, 'index', $3, now() - ($4 || ' minutes')::interval, now() - interval '1 minute')`,
				[TEST_SECTION, id, attempts, String(ageMinutes)],
			);
		}
	}

	test('RCX-157: a batch full of OLDER parked markers still claims the fresh one', async () => {
		await clean();
		const cap = 3;
		await plant([31, 32, 33, 34], cap, 60); // parked, enqueued an hour ago
		await plant([35], 0, 1); // fresh, newest
		const seen: RecordLocator[] = [];
		const queue = new RagQueue(defaultMatrixQueryer()).setIndexer(spyIndexer(true, seen));
		const result = await queue.drain({ batch: 4, maxAttempts: cap });
		expect(result.processed).toBe(4);
		expect(seen.map((l) => l.sectionId)).toContain(35);
		expect(seen[0]?.sectionId).toBe(35); // fresh work goes first
	});

	test('RCX-157: stats().parked is real SQL at the drain cap (cap and cap-1)', async () => {
		await clean();
		await plant([41], 3, 5);
		await plant([42], 2, 5);
		const queue = new RagQueue(defaultMatrixQueryer());
		expect((await queue.stats(3)).parked).toBe(1);
		expect((await queue.stats(2)).parked).toBe(2);
		expect((await queue.stats(4)).parked).toBe(0);
	});

	test('RCX-157: the park line is logged once, on the transition — not on every retry', async () => {
		await clean();
		await plant([51], 2, 5); // one failure from the cap of 3
		await plant([52], 5, 5); // long parked
		const log = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const queue = new RagQueue(defaultMatrixQueryer()).setIndexer(spyIndexer(false, []));
			const result = await queue.drain({ batch: 10, maxAttempts: 3 });
			expect(result.parked).toBe(2);
			const parkLines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('parked'));
			expect(parkLines.length).toBe(1);
			expect(parkLines[0]).toContain(`${TEST_SECTION}/51`);
		} finally {
			log.mockRestore();
		}
	});
});
