/**
 * THE MODEL → PARTITION REGISTRY (audit P3-22, 2026-12-20) — a partition's name is
 * INJECTIVE in the model id, its dimension is VERIFIED on write and on query, and an
 * existing install reaches the schema through the store itself.
 *
 * Before: `rag_create_model_partition` named a model's child table by slugging its id
 * (`[^a-z0-9_]+` → `_`, lower-cased). Two models differing only in punctuation or case
 * (`zzragreg-A.b` / `zzragreg_a_b`) shared one name: the second found the table "already
 * there", never got a partition bound to its value, and every insert failed. The HNSW
 * expression index casts `embedding::vector(D)` once, at creation, so a provider whose
 * vectors changed width failed every insert and query instead of being refused — and
 * the indexer counted that a transient failure, re-embedding the record on every drain.
 *
 * Measured against the SUITE vector database (marked; DB tier) unless noted:
 *   - two colliding-slug models each get their OWN partition, and rows of both land;
 *     two first writes of one fresh model racing register it ONCE;
 *   - a dimension other than the registered one is refused as `rag.dimension_mismatch`,
 *     on write (nothing written) and on a dense query; `rag_drop_model_partition` is the
 *     operator's rebuild door, after which the new dimension provisions cleanly;
 *   - a PRE-REGISTRY partition is ADOPTED under its old name — eagerly when the schema
 *     is applied (dimension from its index, else from a stored row), so a refused first
 *     write cannot roll the adoption back; an empty, index-less one at the first write;
 *     an unregistered one is still found and dropped by the drop door;
 *   - a REAL pre-registry database (old provisioner, no registry, no stamp table, a
 *     slug partition with vectors) is brought to RAG_SCHEMA_SHA256 by ONE store write,
 *     its partition adopted, old and new rows readable; concurrent upgraders all land
 *     on one stamp;
 *   - the schema's identity IS the file's sha256 (RAG_SCHEMA_SHA256): an edit of the
 *     file reds here until the constant follows it, and every install re-applies it;
 *   - HERMETIC: the indexer hands a non-retryable store refusal to the drain instead of
 *     a retryable `false`, from the text AND the image half, and the other half still
 *     runs; no test names a partition by the retired slug idiom.
 *
 * This file DROPS and rebuilds the registry and the stamp of the lane's suite vector
 * database: it relies on the suite run lock (one `bun test` or suite server per lane).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLOSED_EGRESS_POLICY, endpointEgress } from '../../src/ai/egress_decision.ts';
import { RagConfig } from '../../src/ai/rag/config.ts';
import { DeterministicHashProvider } from '../../src/ai/rag/embedding_provider.ts';
import { type RagImageDeps, RagIndexer, type RagStore } from '../../src/ai/rag/indexer.ts';
import type { EmbeddingRow } from '../../src/ai/rag/types.ts';
import {
	denseSearch,
	ensureRagSchema,
	queryDense,
	RAG_SCHEMA_SHA256,
	upsertEmbeddingRows,
	__test as vectorStoreTest,
} from '../../src/ai/rag/vector_store.ts';

import { DedaloError } from '../../src/core/errors/index.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { dropScratchModelPartition } from '../helpers/rag_scratch_partition.ts';

const { ragPool } = vectorStoreTest;

const SECTION = 'zzragreg1';
const MODELS = [
	'zzragreg-A.b',
	'zzragreg_a_b',
	'zzragreg-dim',
	'zzragreg-legacy',
	'zzragreg-lazy',
	'zzragreg-rowonly',
	'zzragreg-empty',
	'zzragreg-race',
	'zzragreg-v1',
] as const;
const ROOT = join(import.meta.dir, '..', '..');
const SCHEMA_FILE = join(ROOT, 'install', 'db', 'rag_embeddings.sql');

/** The provisioner as it shipped before the registry (the base of audit P3-22), vendored. */
const PRE_REGISTRY_PROVISIONER = `
CREATE OR REPLACE FUNCTION rag_create_model_partition(
    p_model text, p_dimension integer,
    p_hnsw_m integer DEFAULT 16, p_hnsw_ef_construction integer DEFAULT 64
) RETURNS void LANGUAGE plpgsql AS $function$
DECLARE
    v_child   text := 'rag_embeddings_' || regexp_replace(lower(p_model), '[^a-z0-9_]+', '_', 'g');
    v_index   text := v_child || '_hnsw_idx';
    v_cast    text;
    v_opclass text;
BEGIN
    IF p_dimension > 2000 THEN
        v_cast := format('halfvec(%s)', p_dimension); v_opclass := 'halfvec_cosine_ops';
    ELSE
        v_cast := format('vector(%s)', p_dimension);  v_opclass := 'vector_cosine_ops';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = v_child) THEN
        EXECUTE format('CREATE TABLE %I PARTITION OF rag_embeddings FOR VALUES IN (%L)', v_child, p_model);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = v_index) THEN
        EXECUTE format(
            'CREATE INDEX %I ON %I USING hnsw ((embedding::%s) %s) WITH (m=%s, ef_construction=%s)',
            v_index, v_child, v_cast, v_opclass, p_hnsw_m, p_hnsw_ef_construction);
    END IF;
END;
$function$;`;

function slugChild(model: string): string {
	return `rag_embeddings_${model.toLowerCase().replace(/[^a-z0-9_]+/g, '_')}`;
}

function vector(dimension: number, seed: number): number[] {
	return Array.from({ length: dimension }, (_, i) => (i + seed) / (dimension + 9));
}

function row(model: string, dimension: number, sectionId: number): EmbeddingRow {
	return {
		sectionTipo: SECTION,
		sectionId,
		componentTipo: 'zzragregt1',
		lang: 'lg-nolan',
		chunkIndex: 0,
		provider: 'zzragreg',
		model,
		dimension,
		embedding: vector(dimension, sectionId),
		sourceHash: `zzragreg-${model}-${sectionId}`.padEnd(64, '0').slice(0, 64),
		sourceText: `zzragreg ${sectionId}`,
		tokenCount: 1,
		parentKey: null,
		chunkMeta: null,
	};
}

async function partitionOf(
	model: string,
): Promise<{ partition: string; dimension: number } | null> {
	const rows = (await ragPool().unsafe(
		'SELECT partition, dimension FROM rag_model_partition WHERE model = $1',
		[model],
	)) as Array<{ partition: string; dimension: number }>;
	return rows[0] ?? null;
}

async function rowsOf(model: string): Promise<number[]> {
	const rows = (await ragPool().unsafe(
		'SELECT section_id FROM rag_embeddings WHERE model = $1 AND section_tipo = $2 ORDER BY section_id',
		[model, SECTION],
	)) as Array<{ section_id: number }>;
	return rows.map((r) => Number(r.section_id));
}

async function stamp(): Promise<string | null> {
	const rows = (await ragPool().unsafe('SELECT sha256 FROM rag_schema_meta')) as Array<{
		sha256: string | null;
	}>;
	return rows[0]?.sha256 ?? null;
}

/** A pre-registry child exactly as the old provisioner left it: slug name, unregistered. */
async function legacyChild(
	model: string,
	shape: { indexDimension: number | null; rowDimension: number | null },
): Promise<string> {
	const child = slugChild(model);
	await ragPool().unsafe(
		`CREATE TABLE "${child}" PARTITION OF rag_embeddings FOR VALUES IN ('${model}')`,
	);
	if (shape.indexDimension !== null) {
		await ragPool().unsafe(
			`CREATE INDEX "${child}_hnsw_idx" ON "${child}" USING hnsw ((embedding::vector(${shape.indexDimension})) vector_cosine_ops)`,
		);
	}
	if (shape.rowDimension !== null) {
		await ragPool().unsafe(
			`INSERT INTO rag_embeddings (section_tipo, section_id, component_tipo, lang, chunk_index, provider, model, dimension, embedding, source_hash)
			 VALUES ($1, 5, 'zzragregt1', 'lg-nolan', 0, 'zzragreg', $2, $3, $4::vector, $5)`,
			[
				SECTION,
				model,
				shape.rowDimension,
				JSON.stringify(vector(shape.rowDimension, 5)),
				'0'.repeat(64),
			],
		);
	}
	return child;
}

/** Re-apply the schema file now, as an upgrade would (eager adoption runs). */
async function reapplySchema(): Promise<void> {
	await ragPool().unsafe('UPDATE rag_schema_meta SET sha256 = NULL');
	await ensureRagSchema();
}

async function sweep(): Promise<void> {
	for (const model of MODELS) await dropScratchModelPartition(model);
}

describe('the schema identity IS the file', () => {
	test('RAG_SCHEMA_SHA256 is the sha256 of install/db/rag_embeddings.sql', () => {
		expect(
			createHash('sha256').update(readFileSync(SCHEMA_FILE)).digest('hex'),
			'install/db/rag_embeddings.sql changed: set RAG_SCHEMA_SHA256 (src/ai/rag/vector_store.ts) to its new sha256 — every install re-applies it on its next write',
		).toBe(RAG_SCHEMA_SHA256);
	});
});

describe('hermetic: the refusal reaches the drain, and no test names a slug partition', () => {
	function indexerOver(store: RagStore, withImages = false): RagIndexer {
		const ontology = {
			getProperties: async () => null,
			getModelByTipo: async (tipo: string) =>
				tipo === 'test2' ? 'section' : 'component_input_text',
			getTranslatable: async () => false,
			getSectionMapRag: async (tipo: string) =>
				tipo === 'test2'
					? { embed: [{ id: 'default', ddo_map: [{ tipo: 'test99', section_tipo: 'self' }] }] }
					: null,
		};
		const config = new RagConfig(ontology as never);
		if (withImages) {
			// One declared image component and no context metadata: the image half embeds.
			Object.assign(config, {
				getContextImages: async () => [{ tipo: 'test88', view: null }],
				getContextMetadata: async () => ({}),
			});
		}
		return new RagIndexer({
			config,
			provider: new DeterministicHashProvider(8),
			ontology: ontology as never,
			store,
			langs: [],
			nolan: 'lg-nolan',
			resolveDocs: async () => [
				{
					group: 'default',
					lang: 'lg-nolan',
					text: 'A text to embed.',
					contributors: [
						{ componentTipo: 'test99', sectionTipos: ['test2'], gated: [], targetRecords: [] },
					],
				},
			],
			recordTitle: async () => 'Record',
			...(withImages ? { image: IMAGE_DEPS } : {}),
		});
	}

	/** A multimodal half that embeds one declared image (context images: test88). */
	const IMAGE_DEPS = {
		provider: {
			embedImage: async () => [vector(8, 1)],
			embedTextForImageSearch: async () => [],
			dimension: () => 8,
			model: () => 'zzragreg-image',
			provider: () => 'local',
			egress: () => endpointEgress('', false),
		},
		extract: async () => ({
			base64: 'b64',
			quality: '1.5MB',
			thumbPath: '/image/thumb/0/x.jpg',
			thumbUrl: '/dedalo/media/image/thumb/0/x.jpg',
			width: 8,
			height: 8,
			bytesHash: 'hash',
		}),
		contextSummary: async () => ({ text: '', contributors: [] }),
		maxPx: 512,
		egressPolicy: CLOSED_EGRESS_POLICY,
	} as unknown as RagImageDeps;

	/** A store refusing ONE model's writes; it records which models it was asked to write. */
	function storeRefusing(model: string, error: unknown): { store: RagStore; written: string[] } {
		const written: string[] = [];
		const store: RagStore = {
			diffHashes: async () => new Map(),
			upsertEmbeddingRows: async (rows) => {
				const asked = rows[0]?.model ?? '';
				if (asked === model) throw error;
				written.push(asked);
			},
			deleteStale: async () => 0,
			deleteRecordModality: async () => {},
			deleteRecord: async () => {},
			listSectionIds: async () => [],
			listIndexedTextIds: async () => [],
			setRecordEmpty: async () => {},
		};
		return { store, written };
	}

	function storeFailingWith(error: unknown): RagStore {
		return {
			diffHashes: async () => new Map(),
			upsertEmbeddingRows: async () => {
				throw error;
			},
			deleteStale: async () => 0,
			deleteRecordModality: async () => {},
			deleteRecord: async () => {},
			listSectionIds: async () => [],
			listIndexedTextIds: async () => [],
			setRecordEmpty: async () => {},
		};
	}

	const locator = { sectionTipo: 'test2', sectionId: 1 };

	test('a non-retryable store refusal (rag.dimension_mismatch) is THROWN to the drain', async () => {
		const refusal = new DedaloError('rag.dimension_mismatch', { coordinates: { model: 'm' } });
		await expect(indexerOver(storeFailingWith(refusal)).indexRecord(locator)).rejects.toBe(refusal);
	});

	test('control: any other store failure stays a retryable false', async () => {
		expect(
			await indexerOver(storeFailingWith(new Error('connection reset'))).indexRecord(locator),
		).toBe(false);
	});

	test('the IMAGE half throws the refusal too; a plain failure there stays false', async () => {
		const refusal = new DedaloError('rag.dimension_mismatch', { coordinates: { model: 'i' } });
		const refused = storeRefusing('zzragreg-image', refusal);
		await expect(indexerOver(refused.store, true).indexRecordImages(locator)).rejects.toBe(refusal);
		const failed = storeRefusing('zzragreg-image', new Error('connection reset'));
		expect(await indexerOver(failed.store, true).indexRecordImages(locator)).toBe(false);
	});

	test('a refused TEXT half does not stop the IMAGE half; the refusal is thrown after it', async () => {
		const refusal = new DedaloError('rag.dimension_mismatch', { coordinates: { model: 't' } });
		const { store, written } = storeRefusing('det-hash-v1', refusal);
		await expect(indexerOver(store, true).indexRecord(locator)).rejects.toBe(refusal);
		expect(written).toEqual(['zzragreg-image']);
	});

	test('no test file tears a partition down by the retired slug name', () => {
		const allowed = new Set([
			'rag_partition_registry_native.test.ts',
			'rag_hnsw_index_use_native.test.ts',
		]);
		// The retired idiom: a partition name built by interpolating into `rag_embeddings_`.
		const slugIdiom = /rag_embeddings_\$\{/;
		// Planted control: the teardown every RAG gate used before the registry is caught.
		expect(
			slugIdiom.test(
				'DROP TABLE IF EXISTS "rag_embeddings_${MODEL.replace(/[^a-z0-9]+/g, \'_\')}"',
			),
		).toBe(true);
		const files = readdirSync(join(ROOT, 'test', 'unit')).filter(
			(name) => name.endsWith('.ts') && !allowed.has(name),
		);
		// Floor on THIS census: the walk read the unit suite, not an empty directory.
		expect(files.length).toBeGreaterThan(500);
		const offenders = files.filter((name) =>
			slugIdiom.test(readFileSync(join(ROOT, 'test', 'unit', name), 'utf-8')),
		);
		expect(
			offenders,
			'use test/helpers/rag_scratch_partition.ts dropScratchModelPartition',
		).toEqual([]);
	});
});

// The DB tier, with its own hooks: a refused suite database never blocks the hermetic cases.
describe.if(DB_READY)('DB tier (suite vector database)', () => {
	beforeAll(async () => {
		await assertTestDatabase('rag_partition_registry_native');
		await ensureRagSchema();
		await sweep();
	});

	afterAll(async () => {
		await sweep();
	});

	describe('rag_create_model_partition through the store', () => {
		test('two models whose ids slug alike each get their OWN partition, and both write', async () => {
			await upsertEmbeddingRows([row('zzragreg-A.b', 8, 1)]);
			await upsertEmbeddingRows([row('zzragreg_a_b', 8, 2)]);
			const first = await partitionOf('zzragreg-A.b');
			const second = await partitionOf('zzragreg_a_b');
			expect(first?.partition).toMatch(/^rag_embeddings_p\d+$/);
			expect(second?.partition).toMatch(/^rag_embeddings_p\d+$/);
			expect(first?.partition).not.toBe(second?.partition);
			expect(await rowsOf('zzragreg-A.b')).toEqual([1]);
			expect(await rowsOf('zzragreg_a_b')).toEqual([2]);
		});

		test('two first writes of one fresh model, racing, register it ONCE and both land', async () => {
			await Promise.all(
				[1, 2, 3, 4].map((id) => upsertEmbeddingRows([row('zzragreg-race', 8, id)])),
			);
			const registered = (await ragPool().unsafe(
				'SELECT count(*)::int AS n FROM rag_model_partition WHERE model = $1',
				['zzragreg-race'],
			)) as { n: number }[];
			expect(registered[0]?.n).toBe(1);
			expect(await rowsOf('zzragreg-race')).toEqual([1, 2, 3, 4]);
		});

		test('a changed dimension is REFUSED, typed, nothing written; a query too; the drop door rebuilds', async () => {
			await upsertEmbeddingRows([row('zzragreg-dim', 8, 3)]);
			await expect(upsertEmbeddingRows([row('zzragreg-dim', 16, 4)])).rejects.toMatchObject({
				code: 'rag.dimension_mismatch',
			});
			expect(await rowsOf('zzragreg-dim')).toEqual([3]);
			// The query path: a 16-wide question against an index built for 8.
			await expect(denseSearch('zzragreg-dim', vector(16, 1), 5)).rejects.toMatchObject({
				code: 'rag.dimension_mismatch',
			});
			expect((await denseSearch('zzragreg-dim', vector(8, 3), 5)).length).toBe(1);
			// …and the identify / object-retrieval builder (queryDense) the same.
			await expect(queryDense('zzragreg-dim', vector(16, 1), 5)).rejects.toMatchObject({
				code: 'rag.dimension_mismatch',
			});
			expect((await queryDense('zzragreg-dim', vector(8, 3), 5)).length).toBe(1);
			await ragPool().unsafe('SELECT rag_drop_model_partition($1)', ['zzragreg-dim']);
			await upsertEmbeddingRows([row('zzragreg-dim', 16, 4)]);
			expect(await partitionOf('zzragreg-dim')).toMatchObject({ dimension: 16 });
			expect(await rowsOf('zzragreg-dim')).toEqual([4]);
		});
	});

	describe('pre-registry partitions are adopted, never orphaned', () => {
		test('EAGER: adopted when the schema is applied, under the old name and the index dimension; a refusal keeps it', async () => {
			const child = await legacyChild('zzragreg-legacy', { indexDimension: 8, rowDimension: 8 });
			await reapplySchema();
			expect(await partitionOf('zzragreg-legacy')).toEqual({ partition: child, dimension: 8 });
			await expect(upsertEmbeddingRows([row('zzragreg-legacy', 16, 6)])).rejects.toMatchObject({
				code: 'rag.dimension_mismatch',
			});
			// The refusal rolled back nothing that matters: the adoption stands.
			expect(await partitionOf('zzragreg-legacy')).toEqual({ partition: child, dimension: 8 });
			await upsertEmbeddingRows([row('zzragreg-legacy', 8, 6)]);
			expect(await rowsOf('zzragreg-legacy')).toEqual([5, 6]);
		});

		test('EAGER, no index: the dimension of a stored row', async () => {
			const child = await legacyChild('zzragreg-rowonly', {
				indexDimension: null,
				rowDimension: 12,
			});
			await reapplySchema();
			expect(await partitionOf('zzragreg-rowonly')).toEqual({ partition: child, dimension: 12 });
		});

		test('an empty, index-less child is adopted at the FIRST write, at its dimension', async () => {
			const child = await legacyChild('zzragreg-empty', {
				indexDimension: null,
				rowDimension: null,
			});
			await reapplySchema();
			expect(await partitionOf('zzragreg-empty')).toBeNull();
			await upsertEmbeddingRows([row('zzragreg-empty', 16, 7)]);
			expect(await partitionOf('zzragreg-empty')).toEqual({ partition: child, dimension: 16 });
			expect(await rowsOf('zzragreg-empty')).toEqual([7]);
		});

		test('the drop door finds a child the registry never adopted', async () => {
			// Built AFTER the last schema application, then refused on its first write: the
			// lazy adoption rolls back with the refusal — the child is still droppable.
			const child = await legacyChild('zzragreg-lazy', { indexDimension: 8, rowDimension: 8 });
			await expect(upsertEmbeddingRows([row('zzragreg-lazy', 16, 8)])).rejects.toMatchObject({
				code: 'rag.dimension_mismatch',
			});
			expect(await partitionOf('zzragreg-lazy')).toBeNull();
			await ragPool().unsafe('SELECT rag_drop_model_partition($1)', ['zzragreg-lazy']);
			const left = (await ragPool().unsafe('SELECT to_regclass($1) AS child', [child])) as {
				child: string | null;
			}[];
			expect(left[0]?.child).toBeNull();
		});
	});

	describe('the upgrade path of an existing install', () => {
		test('a store that is not UTF8 is refused by name before anything is applied (RDA-1745)', async () => {
			const pool = ragPool();
			const real = pool.unsafe;
			await pool.unsafe('UPDATE rag_schema_meta SET sha256 = NULL');
			pool.unsafe = ((text: string, params?: (string | number | null)[]) =>
				text.includes('pg_encoding_to_char')
					? Promise.resolve([{ database: 'zzragreg_ascii', encoding: 'SQL_ASCII' }])
					: real.call(pool, text, params)) as typeof pool.unsafe;
			try {
				const refusal = await upsertEmbeddingRows([row('zzragreg-A.b', 8, 21)]).then(
					() => null,
					(error: unknown) => error as DedaloError,
				);
				expect(refusal?.code).toBe('rag.store_unsupported');
				expect(refusal?.message).toContain('its encoding is SQL_ASCII');
				expect(refusal?.message).toContain("CREATE DATABASE zzragreg_ascii ENCODING 'UTF8'");
				expect(await stamp()).toBeNull();
			} finally {
				pool.unsafe = real;
			}
			await ensureRagSchema();
			expect(await stamp()).toBe(RAG_SCHEMA_SHA256);
		});

		test('concurrent upgraders all succeed and land on one stamp', async () => {
			await ragPool().unsafe('UPDATE rag_schema_meta SET sha256 = NULL');
			await Promise.all([ensureRagSchema(), ensureRagSchema(), ensureRagSchema()]);
			expect(await stamp()).toBe(RAG_SCHEMA_SHA256);
		});

		test('a REAL pre-registry database is brought up by ONE store write, its partitions adopted', async () => {
			// The registered partition this drill must see re-adopted — built HERE.
			await upsertEmbeddingRows([row('zzragreg-A.b', 8, 1)]);
			const registeredBefore = await partitionOf('zzragreg-A.b');
			expect(registeredBefore?.partition).toMatch(/^rag_embeddings_p\d+$/);
			// Rebuild the pre-registry shape: no version table, no registry, no resolver or
			// drop door, the OLD slug provisioner — and a slug partition holding vectors.
			await ragPool().unsafe('DROP TABLE rag_schema_meta');
			await ragPool().unsafe('DROP TABLE rag_model_partition');
			await ragPool().unsafe('DROP FUNCTION rag_partition_of(text)');
			await ragPool().unsafe('DROP FUNCTION rag_drop_model_partition(text)');
			await ragPool().unsafe('DROP FUNCTION rag_legacy_partition_dimension(regclass)');
			await ragPool().unsafe(PRE_REGISTRY_PROVISIONER);
			await ragPool().unsafe('SELECT rag_create_model_partition($1, $2)', ['zzragreg-v1', 8]);
			await ragPool().unsafe(
				`INSERT INTO rag_embeddings (section_tipo, section_id, component_tipo, lang, chunk_index, provider, model, dimension, embedding, source_hash)
				 VALUES ($1, 5, 'zzragregt1', 'lg-nolan', 0, 'zzragreg', 'zzragreg-v1', 8, $2::vector, $3)`,
				[SECTION, JSON.stringify(vector(8, 5)), '0'.repeat(64)],
			);

			await upsertEmbeddingRows([row('zzragreg-v1', 8, 9)]);

			expect(await stamp()).toBe(RAG_SCHEMA_SHA256);
			expect(await partitionOf('zzragreg-v1')).toEqual({
				partition: slugChild('zzragreg-v1'),
				dimension: 8,
			});
			expect(await rowsOf('zzragreg-v1')).toEqual([5, 9]);
			// A model registered before the registry was lost is re-adopted under its own name.
			expect(await partitionOf('zzragreg-A.b')).toEqual(registeredBefore);
		});
	});
});
