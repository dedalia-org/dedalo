/**
 * Gate (RCX-158): the dense vector queries USE the partition's HNSW index.
 *
 * rag_create_model_partition builds an EXPRESSION index —
 * `hnsw ((embedding::vector(D)) vector_cosine_ops)`, `halfvec(D)` above 2000
 * dims — and Postgres uses an expression index only for a query that spells the
 * same expression. The queries said `embedding <=> $1::vector`: every search was
 * a full scan + sort of the model's partition, invisible until it was large.
 *
 * Measured on the PLAN, not the spelling: the exact statement each query
 * function runs (its exported builder) is EXPLAINed on the suite RAG store,
 * sequential scans and sorts priced out (so only an index that yields the
 * distance ORDER can win, whatever the fixture's size), and the plan must name the partition's
 * `<child>_hnsw_idx` — for a vector partition and a halfvec one.
 *
 * And the index path keeps RECALL: an HNSW scan yields `ef_search` candidates
 * and filters after, so a scope whose section is a minority came back empty;
 * runDense sizes ef_search to the LIMIT and scans iteratively (strict order).
 * Private model partitions (`zzhnsw-*`), store rows only, dropped after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { EmbeddingRow } from '../../src/ai/rag/types.ts';
import {
	applyDenseScanSettings,
	type BuiltQuery,
	buildDenseSearch,
	buildQueryDense,
	denseSearch,
	ensureRagSchema,
	PGVECTOR_ITERATIVE_SCAN_SQL,
	queryDense,
	upsertEmbeddingRows,
	__test as vectorStoreTest,
} from '../../src/ai/rag/vector_store.ts';

import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const { denseRows } = vectorStoreTest;

const { ragPool } = vectorStoreTest;

const SECTION = 'zzhnsw1';
const MINORITY = 'zzhnsw2';
const CASES = [
	{ model: 'zzhnsw-vec', dimension: 8 },
	{ model: 'zzhnsw-half', dimension: 2_048 },
] as const;

/** Each model's partition, as the registry named it (rag_model_partition; read in beforeAll). */
const CHILD = new Map<string, string>();

function childOf(model: string): string {
	const child = CHILD.get(model);
	if (child === undefined) throw new Error(`no registered partition for ${model}`);
	return child;
}

/** The partition the registry holds for a model, or null. */
async function registeredChild(model: string): Promise<string | null> {
	const rows = (await ragPool().unsafe(
		'SELECT partition FROM rag_model_partition WHERE model = $1',
		[model],
	)) as { partition: string }[];
	return rows[0]?.partition ?? null;
}

function vectorFor(seed: number, dimension: number): number[] {
	return Array.from({ length: dimension }, (_, i) => ((seed * 31 + i * 7) % 97) / 97 + 0.01);
}

function rowFor(
	model: string,
	dimension: number,
	sectionId: number,
	sectionTipo = SECTION,
): EmbeddingRow {
	return {
		sectionTipo,
		sectionId,
		componentTipo: 'zzhnswt1',
		lang: 'lg-nolan',
		chunkIndex: 0,
		provider: 'zzhnsw',
		model,
		dimension,
		embedding: vectorFor(sectionId, dimension),
		sourceHash: `zzhnsw-${model}-${sectionId}`,
		sourceText: `zzhnsw ${sectionId}`,
		tokenCount: 1,
		parentKey: null,
		chunkMeta: null,
	};
}

async function planOf(query: BuiltQuery): Promise<string> {
	return ragPool().begin(async (transaction) => {
		await transaction.unsafe('SET LOCAL enable_seqscan = off');
		await transaction.unsafe('SET LOCAL enable_sort = off');
		const rows = (await transaction.unsafe(
			`EXPLAIN (FORMAT JSON) ${query.text}`,
			query.params,
		)) as Record<string, unknown>[];
		return JSON.stringify(rows);
	});
}

/**
 * Drop this file's scratch partitions — before (a crashed earlier run's
 * leftovers would skew the fixture) and after. No error is swallowed (`IF
 * EXISTS` already makes absence a no-op) and the catalog is asked that nothing
 * remains.
 */
async function dropScratchPartitions(): Promise<void> {
	for (const { model } of CASES) {
		if ((await registeredChild(model)) !== null) {
			await ragPool().unsafe('SELECT rag_drop_model_partition($1)', [model]);
		}
		// A pre-registry run's slug-named leftover.
		await ragPool().unsafe(
			`DROP TABLE IF EXISTS "rag_embeddings_${model.toLowerCase().replace(/[^a-z0-9_]+/g, '_')}"`,
		);
		const left = (await ragPool().unsafe(
			`SELECT count(*)::int AS n FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
			  WHERE i.inhparent = 'rag_embeddings'::regclass
			    AND pg_get_expr(c.relpartbound, c.oid) = format('FOR VALUES IN (%s)', quote_literal($1::text))`,
			[model],
		)) as { n: number }[];
		expect(left[0]?.n).toBe(0);
		expect(await registeredChild(model)).toBeNull();
	}
}

beforeAll(async () => {
	await assertTestDatabase('rag_hnsw_index_use_native');
	await ensureRagSchema();
	await dropScratchPartitions();
	for (const { model, dimension } of CASES) {
		await upsertEmbeddingRows(
			Array.from({ length: 40 }, (_, i) => rowFor(model, dimension, i + 1)),
		);
		// A fresh model gets the registry's injective name (audit P3-22), never a slug.
		const child = await registeredChild(model);
		expect(child).toMatch(/^rag_embeddings_p\d+$/);
		if (child !== null) CHILD.set(model, child);
	}
	// The recall situation: 400 majority rows crowd the query's neighbourhood;
	// 3 minority-scope rows sit far away (an inverted vector).
	const { model, dimension } = CASES[0];
	const crowd = Array.from({ length: 400 }, (_, i) => rowFor(model, dimension, 100 + i));
	const far = [1, 2, 3].map((i) => {
		const row = rowFor(model, dimension, 900 + i, MINORITY);
		return { ...row, embedding: row.embedding.map((value) => -value) };
	});
	await upsertEmbeddingRows([...crowd, ...far]);
});

afterAll(async () => {
	await dropScratchPartitions();
});

describe('dense queries are answered by the partition HNSW index', () => {
	for (const { model, dimension } of CASES) {
		const vector = vectorFor(999, dimension);

		test(`denseSearch — ${dimension} dims`, async () => {
			const plan = await planOf(buildDenseSearch(model, vector, 10, undefined, [SECTION]));
			expect(plan).toContain(`${childOf(model)}_hnsw_idx`);
		});

		test(`queryDense (with max distance) — ${dimension} dims`, async () => {
			const query = buildQueryDense(model, vector, 10, {
				sectionTipos: [SECTION],
				maxDistance: 0.9,
			});
			expect(await planOf(query)).toContain(`${childOf(model)}_hnsw_idx`);
		});
	}

	test('a minority scope is found through the index (no false-empty)', async () => {
		const { model, dimension } = CASES[0];
		const vector = vectorFor(150, dimension);
		const plan = await planOf(buildDenseSearch(model, vector, 5, undefined, [MINORITY]));
		expect(plan).toContain(`${childOf(model)}_hnsw_idx`);
		// Forced through the index, under runDense's own scan settings.
		const query = buildDenseSearch(model, vector, 5, undefined, [MINORITY]);
		const viaIndex = (await ragPool().begin(async (transaction) => {
			await transaction.unsafe('SET LOCAL enable_seqscan = off');
			await transaction.unsafe('SET LOCAL enable_sort = off');
			await applyDenseScanSettings(transaction, query.limit);
			return transaction.unsafe(query.text, query.params);
		})) as { section_id: number }[];
		expect(viaIndex.map((hit) => Number(hit.section_id)).sort()).toEqual([901, 902, 903]);
		// …and the public functions answer the same.
		const scoped = await denseSearch(model, vector, 5, undefined, [MINORITY]);
		expect(scoped.map((hit) => Number(hit.section_id)).sort()).toEqual([901, 902, 903]);
		const candidates = await queryDense(model, vector, 5, { sectionTipos: [MINORITY] });
		expect(candidates.length).toBe(3);
	});

	test('a scan stopped at pgvector’s own cap is completed, never read as the whole answer (RDA-831)', async () => {
		const { model, dimension } = CASES[0];
		const query = buildDenseSearch(model, vectorFor(150, dimension), 5, undefined, [MINORITY]);
		const { capped, answered } = await ragPool().begin(async (transaction) => {
			await transaction.unsafe('SET LOCAL enable_seqscan = off');
			await transaction.unsafe('SET LOCAL enable_sort = off');
			await transaction.unsafe('SET LOCAL enable_bitmapscan = off');
			await transaction.unsafe('SET LOCAL hnsw.max_scan_tuples = 1');
			await applyDenseScanSettings(transaction, 1);
			return {
				// the situation: the crowd fills the capped scan, the scope's rows lie beyond it
				capped: (await transaction.unsafe(query.text, query.params)) as unknown[],
				answered: await denseRows<{ section_id: number }>(transaction, query),
			};
		});
		expect(capped.length).toBeLessThan(3);
		expect(answered.map((hit) => Number(hit.section_id)).sort()).toEqual([901, 902, 903]);
	});

	test('the index answers the real query too (rows come back, nearest first)', async () => {
		const { model, dimension } = CASES[0];
		const query = buildDenseSearch(model, vectorFor(7, dimension), 5);
		// FORCED through the index (seq scans and sorts priced out, runDense's own
		// scan settings) and the plan asserted in the same transaction — on the
		// small fixture an unforced planner would answer from a seq scan.
		const { plan, rows } = await ragPool().begin(async (transaction) => {
			await transaction.unsafe('SET LOCAL enable_seqscan = off');
			await transaction.unsafe('SET LOCAL enable_sort = off');
			await applyDenseScanSettings(transaction, query.limit);
			const explained = (await transaction.unsafe(
				`EXPLAIN (FORMAT JSON) ${query.text}`,
				query.params,
			)) as Record<string, unknown>[];
			return {
				plan: JSON.stringify(explained),
				rows: (await transaction.unsafe(query.text, query.params)) as {
					section_id: number;
					score: number | string;
				}[],
			};
		});
		expect(plan).toContain(`${childOf(model)}_hnsw_idx`);
		expect(rows.length).toBe(5);
		// The fixture's vectors repeat every 97 seeds: 7's twins score the same.
		expect(Number(rows[0]?.score)).toBeCloseTo(1, 5);
		expect(rows.every((row) => Number(row.section_id) % 97 === 7)).toBe(true);
		const scores = rows.map((row) => Number(row.score));
		expect([...scores].sort((a, b) => b - a)).toEqual(scores);
	});
});

describe('pgvector below 0.8 is refused, never silently short (rag.store_unsupported)', () => {
	test('the version predicate compares numerically, in real SQL', async () => {
		const rows = (await ragPool().unsafe(
			`SELECT extversion, ${PGVECTOR_ITERATIVE_SCAN_SQL} AS ok
			FROM (VALUES ('0.7.4'), ('0.8.0'), ('0.8.3'), ('0.10.1'), ('1.0.0')) AS v(extversion)
			ORDER BY 1`,
		)) as { extversion: string; ok: boolean }[];
		expect(Object.fromEntries(rows.map((row) => [row.extversion, row.ok]))).toEqual({
			'0.7.4': false,
			'0.8.0': true,
			'0.8.3': true,
			'0.10.1': true,
			'1.0.0': true,
		});
	});

	test('an old (or missing) extension is refused with the typed code; the query never runs', async () => {
		for (const answer of [[{ extversion: '0.7.4', iterative_scan: null }], []]) {
			const sent: string[] = [];
			const transaction = {
				async unsafe(text: string) {
					sent.push(text);
					return answer;
				},
			};
			let refusal: unknown = null;
			try {
				await applyDenseScanSettings(transaction, 10);
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(DedaloError);
			expect((refusal as DedaloError).code).toBe('rag.store_unsupported');
			expect(sent.length).toBe(1);
		}
	});

	test('the REAL statement against a pre-0.8 pg_extension: refused, iterative scan never set', async () => {
		// The statement reads `pg_extension` unqualified; a temp table of that name
		// ahead of pg_catalog plays the installed versions, on the real server.
		const outcome = await ragPool().begin(async (transaction) => {
			await transaction.unsafe('SET LOCAL search_path = pg_temp, pg_catalog, public');
			await transaction.unsafe(
				// same column types as the catalog's: a statement prepared earlier on
				// this connection must not change its result type
				'CREATE TEMP TABLE pg_extension ON COMMIT DROP AS SELECT * FROM pg_catalog.pg_extension WITH NO DATA',
			);
			const run = async (version: string | null) => {
				await transaction.unsafe('DELETE FROM pg_temp.pg_extension');
				if (version !== null) {
					await transaction.unsafe(
						"INSERT INTO pg_temp.pg_extension (extname, extversion) VALUES ('vector', $1)",
						[version],
					);
				}
				await transaction.unsafe("SELECT set_config('hnsw.iterative_scan', 'off', true)");
				let code: string | null = null;
				try {
					await applyDenseScanSettings(transaction, 10);
				} catch (error) {
					code = error instanceof DedaloError ? error.code : String(error);
				}
				const rows = (await transaction.unsafe(
					"SELECT current_setting('hnsw.iterative_scan') AS iterative_scan",
				)) as { iterative_scan: string }[];
				return { code, iterativeScan: rows[0]?.iterative_scan };
			};
			return {
				old: await run('0.7.4'),
				missing: await run(null),
				// Anti-vacuity: the same substitution at 0.8.1 is accepted and sets it.
				current: await run('0.8.1'),
			};
		});
		expect(outcome.old).toEqual({ code: 'rag.store_unsupported', iterativeScan: 'off' });
		expect(outcome.missing).toEqual({ code: 'rag.store_unsupported', iterativeScan: 'off' });
		expect(outcome.current).toEqual({ code: null, iterativeScan: 'strict_order' });
	});

	test('the installed pgvector (>= 0.8) gets the iterative scan in the same transaction', async () => {
		const setting = await ragPool().begin(async (transaction) => {
			await applyDenseScanSettings(transaction, 10);
			const rows = (await transaction.unsafe(
				"SELECT current_setting('hnsw.iterative_scan') AS iterative_scan",
			)) as { iterative_scan: string }[];
			return rows[0]?.iterative_scan;
		});
		expect(setting).toBe('strict_order');
	});
});
