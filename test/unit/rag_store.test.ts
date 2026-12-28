import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type { EmbeddingRow } from '../../src/ai/rag/types.ts';
import {
	deleteRecord,
	deleteStale,
	diffHashes,
	listDependentRecords,
	listIndexedTextIds,
	listSectionIds,
	setRecordEmpty,
	upsertEmbeddingRows,
	__test as vectorStoreTest,
} from '../../src/ai/rag/vector_store.ts';
import { config } from '../../src/config/config.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import { dropScratchModelPartition } from '../helpers/rag_scratch_partition.ts';

/**
 * Store I/O against the REAL dedalo7_rag pgvector DB. Adapted from
 * `src/ai/rag2/test/rag_store_integration_php_port.test.ts` (Brick 2) to this
 * branch's functional store on Bun.sql. Uses a UNIQUE throwaway model + synthetic
 * section so it never collides with real data; drops its partition in teardown.
 *
 * NOTE: the rag2 reference DEFERRED the diffHashes round-trip (it had only ever
 * skipped, lacking a RAG DB). Here it runs and passes — the round-trip is exact.
 */

const TEST_MODEL = `ragstoretest${process.pid}`;
const TEST_SECTION = 'ragstoretest99';
const DIM = 4;

function row(
	sectionId: number,
	chunkIndex: number,
	embedding: number[],
	sourceHash: string,
	sourceText: string,
): EmbeddingRow {
	return {
		sectionTipo: TEST_SECTION,
		sectionId,
		componentTipo: 'c_text',
		lang: 'lg-eng',
		chunkIndex,
		provider: 'deterministic-test',
		model: TEST_MODEL,
		dimension: DIM,
		embedding,
		sourceHash,
		sourceText,
		tokenCount: 4,
		parentKey: null,
		chunkMeta: null,
	};
}

afterAll(async () => {
	// Drop the throwaway partition; do NOT close the shared ragSql pool (other rag
	// test files in the same process use it — left to process teardown).
	await dropScratchModelPartition(TEST_MODEL);
});

describe('vector store (dedalo7_rag pgvector)', () => {
	test('upsertEmbeddingRows creates the partition and writes rows atomically', async () => {
		await upsertEmbeddingRows([
			row(1, 0, [1, 0, 0, 0], 'hash-1', 'record one obverse'),
			row(2, 0, [0, 1, 0, 0], 'hash-2', 'record two reverse'),
		]);
		const ids = (await listSectionIds(TEST_SECTION)).sort((a, b) => a - b);
		expect(ids).toEqual([1, 2]);
	});

	test('diffHashes reflects stored hashes; re-upsert replaces (idempotent)', async () => {
		const locator = { sectionTipo: TEST_SECTION, sectionId: 3 };
		await upsertEmbeddingRows([row(3, 0, [1, 0, 0, 0], 'hash-A', 'first')]);
		let diff = await diffHashes(locator, TEST_MODEL);
		expect(diff.get('c_text|lg-eng|0')).toBe('hash-A');

		// Same natural key + new hash → replaces, not duplicates.
		await upsertEmbeddingRows([row(3, 0, [1, 0, 0, 0], 'hash-B', 'second')]);
		diff = await diffHashes(locator, TEST_MODEL);
		expect(diff.size).toBe(1);
		expect(diff.get('c_text|lg-eng|0')).toBe('hash-B');
	});

	test('deleteStale prunes the tail from a chunk_index floor', async () => {
		const locator = { sectionTipo: TEST_SECTION, sectionId: 6 };
		await upsertEmbeddingRows([
			row(6, 0, [1, 0, 0, 0], 'h0', 'chunk zero'),
			row(6, 1, [0, 1, 0, 0], 'h1', 'chunk one'),
			row(6, 2, [0, 0, 1, 0], 'h2', 'chunk two'),
		]);
		// value shrank to 1 chunk → prune chunk_index >= 1.
		const removed = await deleteStale(locator, 'c_text', 'lg-eng', TEST_MODEL, 1);
		expect(removed).toBe(2);
		expect((await diffHashes(locator, TEST_MODEL)).size).toBe(1);
	});

	test('nothing-to-embed marks: indexed for that model, listed as stored, gone with the record (RDA-564)', async () => {
		const locator = { sectionTipo: TEST_SECTION, sectionId: 71 };
		await setRecordEmpty(locator, TEST_MODEL, true);
		expect(await listIndexedTextIds(TEST_SECTION, TEST_MODEL)).toContain(71);
		expect(await listIndexedTextIds(TEST_SECTION, `${TEST_MODEL}other`)).not.toContain(71);
		expect(await listSectionIds(TEST_SECTION)).toContain(71);
		await setRecordEmpty(locator, TEST_MODEL, false);
		expect(await listIndexedTextIds(TEST_SECTION, TEST_MODEL)).not.toContain(71);
		await setRecordEmpty(locator, TEST_MODEL, true);
		await deleteRecord(locator);
		expect(await listSectionIds(TEST_SECTION)).not.toContain(71);
	});

	test('listDependentRecords pages the records resolved through a target, never the target itself (RDA-463)', async () => {
		const target = { sectionTipo: TEST_SECTION, sectionId: 81 };
		const through = (id: number) => ({
			...row(id, 0, [1, 0, 0, 0], `dep${id}`, 'term'),
			chunkMeta: { depends_on: [target] },
		});
		await upsertEmbeddingRows([
			through(81),
			through(82),
			through(83),
			row(84, 0, [1, 0, 0, 0], 'h', 'x'),
		]);
		const first = await listDependentRecords(target, null, 1);
		expect(first).toEqual([{ sectionTipo: TEST_SECTION, sectionId: 82 }]);
		expect(await listDependentRecords(target, first[0] ?? null, 10)).toEqual([
			{ sectionTipo: TEST_SECTION, sectionId: 83 },
		]);
		for (const id of [81, 82, 83, 84]) {
			await deleteRecord({ sectionTipo: TEST_SECTION, sectionId: id });
		}
	});

	test('a record whose document had no text yet is found by what that document waits on (RDA-832)', async () => {
		const target = { sectionTipo: TEST_SECTION, sectionId: 85 };
		const [empty, partly] = [86, 87].map((sectionId) => ({ sectionTipo: TEST_SECTION, sectionId }));
		if (empty === undefined || partly === undefined) throw new Error('unreachable');
		await setRecordEmpty(empty, TEST_MODEL, true, [target]);
		await setRecordEmpty(partly, TEST_MODEL, false, [target]);
		expect(await listDependentRecords(target, null, 10)).toEqual([empty, partly]);
		expect(await listDependentRecords(target, empty, 10)).toEqual([partly]);
		// the next pass finds the text stored: nothing waits any more
		for (const host of [empty, partly]) await setRecordEmpty(host, TEST_MODEL, false);
		expect(await listDependentRecords(target, null, 10)).toEqual([]);
	});

	test('deleteRecord removes ALL chunks for a record', async () => {
		const locator = { sectionTipo: TEST_SECTION, sectionId: 4 };
		await upsertEmbeddingRows([
			row(4, 0, [1, 0, 0, 0], 'd0', 'chunk zero'),
			row(4, 1, [0, 1, 0, 0], 'd1', 'chunk one'),
		]);
		expect((await diffHashes(locator, TEST_MODEL)).size).toBe(2);
		await deleteRecord(locator);
		expect((await diffHashes(locator, TEST_MODEL)).size).toBe(0);
	});
});

/** The code of the typed error `work` ends in, or what it returned. */
async function outcomeOf(work: Promise<unknown>): Promise<unknown> {
	return await work.then(
		() => 'completed',
		(error: { code?: string }) => error.code,
	);
}

describe('the vector pool keeps the database bounds of the matrix pools', () => {
	const { openRagPool, ragPool } = vectorStoreTest;

	test.each([
		['unset: DB_SSLMODE', undefined],
		['DEDALO_RAG_DB_SSLMODE', config.db.sslMode === 'require' ? 'disable' : 'require'],
	])('TLS mode is its own key, never the ambient PGSSLMODE (RDA-872) — %s', async (_name, own) => {
		// Bun's numbering of the modes; the ambient value is the other end of the scale.
		const modes = ['disable', 'prefer', 'require', 'verify-ca', 'verify-full'];
		const configured = modes.indexOf(own ?? config.db.sslMode);
		// A TCP route (never connected to): Bun negotiates no TLS over a unix socket.
		const ambient = {
			PGSSLMODE: configured === 4 ? 'disable' : 'verify-full',
			DEDALO_RAG_DB_HOSTNAME_CONN: 'db.example.org',
			// Empty is unset: whatever this machine's own .env says is not what is measured.
			DEDALO_RAG_DB_SSLMODE: own ?? '',
		};
		const before = Object.keys(ambient).map((key) => [key, process.env[key]] as const);
		Object.assign(process.env, ambient);
		const pool = openRagPool({ max: 1, acquireTimeoutMs: 0, statementTimeoutMs: 0 });
		try {
			expect(pool.options.hostname).toBe('db.example.org');
			expect(pool.options.sslMode).toBe(configured);
		} finally {
			for (const [key, value] of before) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await pool.end();
		}
	});

	test('a statement past the ceiling is db.statement_timeout; index work is exempt (RDA-1427)', async () => {
		const pool = openRagPool({ max: 1, acquireTimeoutMs: 0, statementTimeoutMs: 150 });
		const slow = 'SELECT pg_sleep(0.6)';
		try {
			expect(await outcomeOf(pool.unsafe(slow))).toBe('db.statement_timeout');
			expect(await outcomeOf(pool.begin((transaction) => transaction.unsafe(slow)))).toBe(
				'db.statement_timeout',
			);
			expect(await outcomeOf(pool.unbounded(slow))).toBe('completed');
			// the lifted ceiling was the transaction's own: the connection is bounded again
			expect(await outcomeOf(pool.unsafe(slow))).toBe('db.statement_timeout');
		} finally {
			await pool.end();
		}
		const [live] = (await ragPool().unsafe(
			"SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'",
		)) as { ms: number }[];
		expect(live?.ms).toBe(config.ops.dbStatementTimeoutMs);
	});

	test("who cancelled is the server's word, not our clock: an early ceiling is typed, a user's cancel stays raw", async () => {
		// The server's deadline runs on the wall clock, ours on a monotonic one: a corrected
		// wall clock fires the ceiling early by ours. The server's clock cannot be moved, so
		// ours is driven: 0 until the statement is under way, then `elapsedMs`.
		const ceilingMs = 250;
		const pool = openRagPool({ max: 1, acquireTimeoutMs: 0, statementTimeoutMs: ceilingMs });
		const raise = (message: string) =>
			`DO $$ BEGIN PERFORM pg_sleep(0.1); RAISE EXCEPTION '${message}' USING ERRCODE = '57014'; END $$`;
		const timeout = raise('canceling statement due to statement timeout');
		const userRequest = raise('canceling statement due to user request');
		const translated = raise('sentencia cancelada por tiempo agotado');
		const at = async (elapsedMs: number, run: () => Promise<unknown>) => {
			let reading = 0;
			const clock = spyOn(performance, 'now').mockImplementation(() => reading);
			const underWay = setTimeout(() => {
				reading = elapsedMs;
			}, 50);
			try {
				return await outcomeOf(run());
			} finally {
				clearTimeout(underWay);
				clock.mockRestore();
			}
		};
		const pooled = (text: string) => () => pool.unsafe(text);
		const inTransaction = (text: string) => () =>
			pool.begin((transaction) => transaction.unsafe(text));
		const TYPED = 'db.statement_timeout';
		const RAW = 'ERR_POSTGRES_SERVER_ERROR';
		try {
			// opened first: the connection's own start is not what is timed
			expect(await outcomeOf(pool.unsafe('SELECT 1'))).toBe('completed');
			expect({
				early: await at(ceilingMs - 0.2, pooled(timeout)),
				earlyInTransaction: await at(ceilingMs - 0.2, inTransaction(timeout)),
				farEarly: await at(ceilingMs - 150, pooled(timeout)),
				realEarly: await at(ceilingMs - 0.2, pooled('SELECT pg_sleep(0.6)')),
				userRequestEarly: await at(ceilingMs - 100, pooled(userRequest)),
				userRequestLate: await at(ceilingMs + 50, pooled(userRequest)),
				translatedLate: await at(ceilingMs, pooled(translated)),
				translatedDrift: await at(ceilingMs - 3, pooled(translated)),
				translatedEarly: await at(ceilingMs - 50, pooled(translated)),
				unbounded: await at(ceilingMs + 50, () => pool.unbounded(timeout)),
			}).toEqual({
				early: TYPED,
				earlyInTransaction: TYPED,
				farEarly: TYPED,
				realEarly: TYPED,
				userRequestEarly: RAW,
				userRequestLate: RAW,
				translatedLate: TYPED,
				translatedDrift: TYPED,
				translatedEarly: RAW,
				unbounded: RAW,
			});
		} finally {
			await pool.end();
		}
	});

	test('a caller waits for a connection no longer than the acquire bound (RDA-1427)', async () => {
		const pool = openRagPool({ max: 1, acquireTimeoutMs: 80, statementTimeoutMs: 0 });
		try {
			const held = pool.unsafe('SELECT pg_sleep(0.5)');
			expect(await outcomeOf(pool.unsafe('SELECT 1'))).toBe('db.pool_exhausted');
			expect(await outcomeOf(pool.begin((transaction) => transaction.unsafe('SELECT 1')))).toBe(
				'db.pool_exhausted',
			);
			await held;
			// a refused waiter left the queue: the freed slot is usable, more than once
			expect(await outcomeOf(pool.unsafe('SELECT 1'))).toBe('completed');
			expect(await outcomeOf(pool.unsafe('SELECT 1'))).toBe('completed');
		} finally {
			await pool.end();
		}
	});

	test('its statements are timed: the tap counts them and a slow one is logged (RDA-1427)', async () => {
		const { report } = await runWithQueryTap('vector pool', async () => {
			await ragPool().unsafe('SELECT 1');
			await ragPool().begin((transaction) => transaction.unsafe('SELECT 1'));
		});
		expect(report.byLane).toMatchObject({ pooled: 1, transaction: 1 });
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		const clock = spyOn(performance, 'now');
		let now = 0;
		// every reading is an hour after the last: any observed statement is a slow one
		clock.mockImplementation(() => (now += 3_600_000));
		try {
			await ragPool().unsafe('SELECT 1 AS zzslow');
			const lines = warn.mock.calls.map((call) => String(call[0]));
			expect(lines.join('\n')).toMatch(/\[db\] slow query .*\[vector store\] SELECT 1 AS zzslow/);
		} finally {
			clock.mockRestore();
			warn.mockRestore();
		}
	});
});
