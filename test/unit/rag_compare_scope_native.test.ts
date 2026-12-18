/**
 * WHERE A SEED'S NEIGHBOURS ARE LOOKED FOR (RCZ-162).
 *
 * `similar_to` and `similar_objects` take the seed as `{section_tipo, section_id}` and
 * read the neighbour scope from the SAME `section_tipo` — always present, so the
 * section's configured `properties.rag.context.compare_scope` was dead and a seed only
 * ever met its own section.
 *
 *   A  no option: the configured compare_scope (another section) is searched;
 *   B  `compare_scope` names the scope itself, over the configured one;
 *   C  a seed whose section configures none meets its own section, and only that;
 *   D  a `compare_scope` that is no well-formed tipo is refused, never replaced by another.
 *
 * THE SITUATION: a scratch VIRTUAL section of test2 (`zzragsc1`) whose rag context says
 * `compare_scope: ['test3']`; one seed on it, one record on test3, two on test2. Vectors
 * are written straight into the suite RAG store; all share one vector, so only the scope
 * separates them. Mutant (red): the scope read from `section_tipo` again → A + B;
 * the malformed scope falling back to the configured one → D.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ragApiActions } from '../../src/ai/rag/api.ts';
import { DeterministicHashProvider } from '../../src/ai/rag/embedding_provider.ts';
import { DeterministicMultimodalProvider } from '../../src/ai/rag/multimodal_embedding_provider.ts';
import type { EmbeddingRow } from '../../src/ai/rag/types.ts';
import { deleteRecordChunks, upsertEmbeddingRows } from '../../src/ai/rag/vector_store.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const ENV = {
	DEDALO_RAG_ENABLED: 'true',
	DEDALO_RAG_MEDIA_ENABLED: 'true',
	DEDALO_RAG_EMBEDDING_PROVIDER: 'deterministic',
	DEDALO_RAG_MULTIMODAL_ENDPOINT: '',
} as const;
const PRIOR = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
Object.assign(process.env, ENV);

const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const TLD = 'zzragsc';
const SEED_SECTION = 'zzragsc1';
const GROUP = 'zzragsc';
const RECORDS = [
	[SEED_SECTION, 946791],
	['test3', 946792],
	['test2', 946793],
	['test2', 946794],
] as const;
const SEED = { section_tipo: SEED_SECTION, section_id: 946791 };
const PLAIN_SEED = { section_tipo: 'test2', section_id: 946794 };

const text = new DeterministicHashProvider();
const image = new DeterministicMultimodalProvider({ model: 'deterministic-multimodal' });

function row(
	[sectionTipo, sectionId]: readonly [string, number],
	modality: 'text' | 'image',
	embedding: number[],
): EmbeddingRow {
	const isText = modality === 'text';
	return {
		sectionTipo,
		sectionId,
		componentTipo: isText ? `rag:${GROUP}` : 'test99',
		lang: isText ? 'lg-eng' : 'lg-nolan',
		chunkIndex: 0,
		provider: isText ? text.name : image.provider(),
		model: isText ? text.model : image.model(),
		dimension: embedding.length,
		embedding,
		sourceHash: `rcz162-${sectionTipo}-${sectionId}-${modality}`,
		sourceText: isText ? 'bronze rider' : '',
		tokenCount: 2,
		modality,
		sourceKind: isText ? 'text' : 'image_visual',
		egressClass: 'public',
		parentKey: null,
		chunkMeta: {
			contributors: isText
				? [{ componentTipo: 'test52', sectionTipos: [sectionTipo], gated: [] }]
				: [],
		},
	};
}

async function sweep(): Promise<void> {
	for (const [sectionTipo, sectionId] of RECORDS) {
		await deleteRecordChunks(sectionTipo, sectionId);
		await cleanScratchRecord(sectionTipo, sectionId, 'matrix_test');
	}
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	await clearOntologyDerivedCaches();
}

beforeAll(async () => {
	await assertTestDatabase('rag_compare_scope_native');
	await sweep();
	await sql.unsafe(
		`INSERT INTO dd_ontology (tipo, parent, model, tld, term, is_model, is_translatable, is_main, relations, properties)
		 VALUES ($1, 'test1', 'section', $2, '{"lg-eng":"scratch compare-scope section"}'::jsonb, false, false, false,
		         '[{"tipo":"test2"}]'::jsonb, $3::text::jsonb)`,
		[SEED_SECTION, TLD, JSON.stringify({ rag: { context: { compare_scope: ['test3'] } } })],
	);
	await clearOntologyDerivedCaches();
	for (const [sectionTipo, sectionId] of RECORDS) {
		await createScratchRecord(sectionTipo, sectionId, {}, { table: 'matrix_test' });
	}
	const [textVector] = await text.embed(['bronze rider']);
	const [imageVector] = await image.embedTextForImageSearch(['bronze rider']);
	if (!textVector || !imageVector) throw new Error('rcz162 fixture: no vector');
	await upsertEmbeddingRows(
		RECORDS.flatMap((record) => [
			row(record, 'text', textVector),
			row(record, 'image', imageVector),
		]),
	);
});

afterAll(async () => {
	await sweep();
	for (const [key, value] of Object.entries(PRIOR)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

async function neighbours(
	action: 'similar_to' | 'similar_objects',
	options: Record<string, unknown>,
): Promise<string[]> {
	const { body } = await ragApiActions[action](
		{ options: { group: GROUP, similarity_mode: 'visual', limit: 10, ...options } } as never as Rqo,
		{ requestId: 'rcz162', session: null, principal: ROOT } as never,
	);
	expect(body.ok).toBe(true);
	const ours = new Set(RECORDS.map(([, id]) => id as number));
	return (body.data as { section_tipo: string; section_id: number }[])
		.filter((hit) => ours.has(Number(hit.section_id)))
		.map((hit) => `${hit.section_tipo}/${hit.section_id}`)
		.sort();
}

describe('RCZ-162 — the neighbour scope of a seeded search', () => {
	for (const action of ['similar_to', 'similar_objects'] as const) {
		test(`A: ${action} with no option searches the section's configured compare_scope`, async () => {
			expect(await neighbours(action, SEED)).toEqual(['test3/946792']);
			expect(await neighbours(action, { ...SEED, compare_scope: null })).toEqual(['test3/946792']);
		});

		test(`B: ${action} searches the compare_scope the request names (string or list)`, async () => {
			const both = ['test2/946793', 'test2/946794'];
			expect(await neighbours(action, { ...SEED, compare_scope: 'test2' })).toEqual(both);
			expect(await neighbours(action, { ...SEED, compare_scope: ['test2', 'test3'] })).toEqual([
				...both,
				'test3/946792',
			]);
		});

		test(`D: ${action} refuses a malformed compare_scope`, async () => {
			for (const compare_scope of [
				'',
				[],
				[5],
				['test2', 5],
				'People',
				' test2 ',
				{ section_tipo: 'test2' },
			]) {
				const call = ragApiActions[action](
					{ options: { ...SEED, group: GROUP, compare_scope } } as never as Rqo,
					{ requestId: 'rcz162', session: null, principal: ROOT } as never,
				);
				await expect(call).rejects.toMatchObject({ code: 'request.invalid_options' });
			}
		});

		test(`C: ${action} from a section that configures none stays in that section`, async () => {
			expect(await neighbours(action, PLAIN_SEED)).toEqual(['test2/946793']);
		});
	}
});
