/**
 * THE ONE TEARDOWN of a suite test's scratch embedding-model partition (audit P3-22).
 *
 * A model's child table is named by the registry (`rag_model_partition`,
 * install/db/rag_embeddings.sql): `rag_embeddings_p<n>`, or a pre-registry slug name it
 * adopted. A test that dropped `"rag_embeddings_<slug>"` itself dropped NOTHING once
 * names stopped being slugs — every run leaked a partition, its HNSW index, its registry
 * row and its vectors. This asks the schema's own resolver (`rag_partition_of`) and drop
 * door (`rag_drop_model_partition`), then asserts the model holds no partition.
 *
 * Marker-guarded: it writes only to a vector database that says it is the suite's.
 */

import { assertTestRagDatabase } from '../../src/ai/rag/test_rag_db.ts';
import { ensureRagSchema, __test as vectorStoreTest } from '../../src/ai/rag/vector_store.ts';

const { ragPool } = vectorStoreTest;

async function partitionOf(model: string): Promise<string | null> {
	const rows = (await ragPool().unsafe('SELECT rag_partition_of($1) AS partition', [model])) as {
		partition: string | null;
	}[];
	return rows[0]?.partition ?? null;
}

/** Drop `model`'s partition (vectors, index, registry row); a model without one is a no-op. */
export async function dropScratchModelPartition(model: string): Promise<void> {
	await assertTestRagDatabase(ragPool(), 'dropScratchModelPartition');
	await ensureRagSchema();
	if ((await partitionOf(model)) !== null) {
		await ragPool().unsafe('SELECT rag_drop_model_partition($1)', [model]);
	}
	const left = await partitionOf(model);
	if (left !== null) {
		throw new Error(`scratch partition of model '${model}' survived its drop: ${left}`);
	}
}
