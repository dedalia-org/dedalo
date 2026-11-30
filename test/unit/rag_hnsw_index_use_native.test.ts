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
	queryDense,
	ragSql,
	upsertEmbeddingRows,
} from '../../src/ai/rag/vector_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const SECTION = 'zzhnsw1';
const MINORITY = 'zzhnsw2';
const CASES = [
	{ model: 'zzhnsw-vec', dimension: 8 },
	{ model: 'zzhnsw-half', dimension: 2_048 },
] as const;

function childOf(model: string): string {
	return `rag_embeddings_${model.toLowerCase().replace(/[^a-z0-9_]+/g, '_')}`;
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
	return ragSql.begin(async (transaction) => {
		await transaction.unsafe('SET LOCAL enable_seqscan = off');
		await transaction.unsafe('SET LOCAL enable_sort = off');
		const rows = (await transaction.unsafe(
			`EXPLAIN (FORMAT JSON) ${query.text}`,
			query.params,
		)) as Record<string, unknown>[];
		return JSON.stringify(rows);
	});
}

beforeAll(async () => {
	await assertTestDatabase('rag_hnsw_index_use_native');
	for (const { model, dimension } of CASES) {
		await upsertEmbeddingRows(
			Array.from({ length: 40 }, (_, i) => rowFor(model, dimension, i + 1)),
		);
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
	for (const { model } of CASES) {
		await ragSql.unsafe(`DROP TABLE IF EXISTS "${childOf(model)}"`).catch(() => {});
	}
});

describe('dense queries are answered by the partition HNSW index', () => {
	for (const { model, dimension } of CASES) {
		const index = `${childOf(model)}_hnsw_idx`;
		const vector = vectorFor(999, dimension);

		test(`denseSearch — ${dimension} dims`, async () => {
			const plan = await planOf(buildDenseSearch(model, vector, 10, undefined, [SECTION]));
			expect(plan).toContain(index);
		});

		test(`queryDense (with max distance) — ${dimension} dims`, async () => {
			const query = buildQueryDense(model, vector, 10, {
				sectionTipos: [SECTION],
				maxDistance: 0.9,
			});
			expect(await planOf(query)).toContain(index);
		});
	}

	test('a minority scope is found through the index (no false-empty)', async () => {
		const { model, dimension } = CASES[0];
		const vector = vectorFor(150, dimension);
		const plan = await planOf(buildDenseSearch(model, vector, 5, undefined, [MINORITY]));
		expect(plan).toContain(`${childOf(model)}_hnsw_idx`);
		// Forced through the index, under runDense's own scan settings.
		const query = buildDenseSearch(model, vector, 5, undefined, [MINORITY]);
		const viaIndex = (await ragSql.begin(async (transaction) => {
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

	test('the index answers the real query too (rows come back, nearest first)', async () => {
		const { model, dimension } = CASES[0];
		const query = buildDenseSearch(model, vectorFor(7, dimension), 5);
		const rows = (await ragSql.unsafe(query.text, query.params)) as {
			section_id: number;
			score: number | string;
		}[];
		expect(rows.length).toBe(5);
		// The fixture's vectors repeat every 97 seeds: 7's twins score the same.
		expect(Number(rows[0]?.score)).toBeCloseTo(1, 5);
		expect(rows.every((row) => Number(row.section_id) % 97 === 7)).toBe(true);
		const scores = rows.map((row) => Number(row.score));
		expect([...scores].sort((a, b) => b - a)).toEqual(scores);
	});
});
