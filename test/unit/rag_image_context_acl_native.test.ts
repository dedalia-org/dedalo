/**
 * RCD-08 — an image vector's CONTEXT is gated like the components that wrote it.
 *
 * An image row's `source_text` is the context summary ("typology: X · period:
 * Y") the indexer composes under the RAG system principal from the section's
 * declared metadata ROLE components. It rides out verbatim as `context`
 * (similar_objects / search_by_text_image / identify_by_image) and as the
 * `snippet` of a text search whose lexical leg matched it, and it is the
 * lexical query of a hybrid similarity search. Before the fix the image row
 * recorded no contributors and the ACL gate authorized it on [section, media
 * component] only: a role allowed the image but holding 0 on a role component
 * received that component's value in clear (and could probe it lexically).
 *
 * The law now (the group-chunk law, RAG-01): the indexer records every role
 * component whose value entered the summary as a chunk contributor, and the ACL
 * gate requires ≥1 on each — a row whose context the caller may not read in
 * full is not returned at all. An image row written before this law (media_tipo
 * + context text, no contributors) cannot say what fed it: fail closed.
 *
 * THE SITUATION (generic `test` TLD, no ontology node): test2 scratch records
 * 946731-946734 in matrix_test, all inside the read-door CONTROL persona's
 * project. Roles: `typology` → test52 (CONTROL reads it), `period` → test162
 * (CONTROL holds 0). Rows are written by the REAL indexer (real context
 * builder, real store) with a stand-in extractor and the offline multimodal
 * provider under a private model partition `zzctxacl-mm` (dropped after); all
 * share one vector, so every record is every other's nearest neighbour.
 *     946731 OPEN     typology only               — readable context
 *     946732 SHOWN    typology only               — the readable neighbour
 *     946733 DENIED   typology + period (glyph)   — context holds a 0-grant role
 *     946734 LEGACY   row rewritten without contributors (a pre-law row)
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CLOSED_EGRESS_POLICY } from '../../src/ai/egress_decision.ts';
import { buildImageContextSummary } from '../../src/ai/rag/image_source.ts';
import { defaultRagStore, RagIndexer } from '../../src/ai/rag/indexer.ts';
import { DeterministicMultimodalProvider } from '../../src/ai/rag/multimodal_embedding_provider.ts';
import { ObjectRetrieval } from '../../src/ai/rag/object_retrieval.ts';
import { aclFilterCandidates, semanticSearch } from '../../src/ai/rag/retrieval.ts';
import type { Candidate } from '../../src/ai/rag/types.ts';
import {
	deleteRecordChunks,
	lexicalQuery,
	queryDense,
	upsertEmbeddingRows,
	__test as vectorStoreTest,
} from '../../src/ai/rag/vector_store.ts';

import {
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { dropScratchModelPartition } from '../helpers/rag_scratch_partition.ts';
import {
	DOOR_CONTROL_USER_ID,
	doorProjectLocator,
	installReadDoorIdentityFixture,
	removeReadDoorIdentityFixture,
} from '../helpers/read_door_identity_fixture.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const { ragPool } = vectorStoreTest;

process.env.DEDALO_RAG_ENABLED = 'true';
const PRIOR_EMBEDDING_PROVIDER = process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
process.env.DEDALO_RAG_EMBEDDING_PROVIDER = 'deterministic';

const SECTION = 'test2';
const FILTER = 'test41';
const IMAGE_COMPONENT = 'test99';
const OPEN_ROLE = 'test52'; // component_input_text, CONTROL = 1
const DENIED_ROLE = 'test162'; // component_input_text, CONTROL = 0
const IMAGE_MODEL = 'zzctxacl-mm';
const GLYPH = 'zzctxaclglyph';

const OPEN = 946731;
const SHOWN = 946732;
const DENIED = 946733;
const LEGACY = 946734;
const ALL_IDS = [OPEN, SHOWN, DENIED, LEGACY];
const WITH_PERIOD = new Set([DENIED, LEGACY]);

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
let control: Principal;

const provider = new DeterministicMultimodalProvider({ model: IMAGE_MODEL, dimension: 64 });
const objectRetrieval = new ObjectRetrieval(provider);

const indexer = new RagIndexer({
	config: {
		getEmbedGroups: async () => [],
		getContextImages: async () => [{ tipo: IMAGE_COMPONENT, view: 'obverse' }],
		getContextMetadata: async () => ({ typology: OPEN_ROLE, period: DENIED_ROLE }),
	} as never,
	provider: { name: 'unused', model: 'unused-text', embed: async () => [] } as never,
	ontology: {} as never,
	store: defaultRagStore(),
	langs: ['lg-eng'],
	nolan: 'lg-nolan',
	resolveDocs: async () => [],
	recordTitle: async () => '',
	image: {
		provider,
		// The ONE stand-in: identical bytes for every record (one shared vector).
		extract: async ({ sectionId }) => ({
			base64: 'cmNkMDg=',
			quality: '1.5MB',
			thumbPath: null,
			thumbUrl: null,
			width: 10,
			height: 10,
			bytesHash: `rcd08-${sectionId}`,
		}),
		contextSummary: buildImageContextSummary,
		maxPx: 512,
		egressPolicy: CLOSED_EGRESS_POLICY,
	},
});

async function sweep(): Promise<void> {
	for (const id of ALL_IDS) {
		await deleteRecordChunks(SECTION, id);
		await cleanScratchRecord(SECTION, id);
	}
}

/** The stored chunk_meta of one record's image row. */
async function storedMeta(sectionId: number): Promise<Record<string, unknown>> {
	const rows = (await ragPool().unsafe(
		'SELECT chunk_meta FROM rag_embeddings WHERE section_tipo = $1 AND section_id = $2 AND model = $3',
		[SECTION, sectionId, IMAGE_MODEL],
	)) as { chunk_meta: unknown }[];
	const raw = rows[0]?.chunk_meta;
	return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
}

/** The context text stored with one record's image row. */
async function storedText(sectionId: number): Promise<string | null | undefined> {
	return (await allImageCandidates()).find((row) => row.sectionId === sectionId)?.sourceText;
}

beforeAll(async () => {
	await assertTestDatabase('rag_image_context_acl_native');
	await installReadDoorIdentityFixture();
	await sweep();
	for (const id of ALL_IDS) {
		const strings: Record<string, unknown[]> = {
			[OPEN_ROLE]: [{ id: 1, lang: 'lg-eng', value: 'amphora' }],
		};
		if (WITH_PERIOD.has(id)) strings[DENIED_ROLE] = [{ id: 1, lang: 'lg-nolan', value: GLYPH }];
		await createScratchRecord(SECTION, id, {
			string: strings,
			relation: { [FILTER]: [{ ...doorProjectLocator(), from_component_tipo: FILTER }] },
		});
		const indexed = await indexer.indexRecordImages({ sectionTipo: SECTION, sectionId: id });
		if (!indexed) throw new Error(`rcd08 fixture: indexing ${SECTION}/${id} failed`);
	}
	// LEGACY: the shape every image row had before the law — context, no contributors.
	const { contributors: _dropped, ...legacyMeta } = await storedMeta(LEGACY);
	await ragPool().unsafe(
		'UPDATE rag_embeddings SET chunk_meta = $4::jsonb WHERE section_tipo = $1 AND section_id = $2 AND model = $3',
		[SECTION, LEGACY, IMAGE_MODEL, JSON.stringify(legacyMeta)],
	);
	control = await resolvePrincipal(DOOR_CONTROL_USER_ID);
});

afterAll(async () => {
	await sweep();
	await dropScratchModelPartition(IMAGE_MODEL);
	await removeReadDoorIdentityFixture();
	delete process.env.DEDALO_RAG_ENABLED;
	if (PRIOR_EMBEDDING_PROVIDER === undefined) delete process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
	else process.env.DEDALO_RAG_EMBEDDING_PROVIDER = PRIOR_EMBEDDING_PROVIDER;
});

const similar = async (principal: Principal, seed: number, mode: 'visual' | 'hybrid') =>
	objectRetrieval.findSimilarObjects(
		principal,
		{ sectionTipo: SECTION, sectionId: seed },
		{ sectionTipos: [SECTION], mode, topK: 10 },
	);

const ids = (hits: Candidate[]) => hits.map((hit) => hit.sectionId);
const leaks = (texts: (string | null)[]) => texts.some((text) => (text ?? '').includes(GLYPH));

/** Every image row of the scratch records, straight from the partition (no ACL). */
async function allImageCandidates(): Promise<Candidate[]> {
	const [vector] = await provider.embedImage(['cmNkMDg=']);
	return queryDense(IMAGE_MODEL, vector as number[], 20, {
		sectionTipos: [SECTION],
		modality: 'image',
		maxDistance: null,
	});
}

describe('RCD-08 — image context is gated per contributing role component', () => {
	test('the contrast is live: CONTROL reads test2, its image and test52 — not test162', async () => {
		expect(control).toMatchObject({ isGlobalAdmin: false });
		expect(await getPermissions(control, SECTION, SECTION)).toBe(1);
		expect(await getPermissions(control, SECTION, IMAGE_COMPONENT)).toBe(1);
		expect(await getPermissions(control, SECTION, OPEN_ROLE)).toBe(1);
		expect(await getPermissions(control, SECTION, DENIED_ROLE)).toBe(0);
	});

	test('the indexer records each role component whose value entered the context', async () => {
		const denied = await storedMeta(DENIED);
		const open = await storedMeta(OPEN);
		const tipos = (meta: Record<string, unknown>) =>
			((meta.contributors ?? []) as { componentTipo: string; sectionTipos: string[] }[]).map(
				(entry) => `${entry.componentTipo}@${entry.sectionTipos.join(',')}`,
			);
		expect(tipos(denied).sort()).toEqual([`${DENIED_ROLE}@${SECTION}`, `${OPEN_ROLE}@${SECTION}`]);
		// An EMPTY role fed nothing, so it gates nothing.
		expect(tipos(open)).toEqual([`${OPEN_ROLE}@${SECTION}`]);
	});

	test('premise: the superuser sees DENIED with the glyph in its context', async () => {
		const hits = await similar(SUPERUSER, OPEN, 'visual');
		expect(ids(hits).sort()).toEqual([SHOWN, DENIED]);
		expect(leaks(hits.map((hit) => hit.sourceText))).toBe(true);
	});

	test('a pre-law row is stored (raw partition) yet withheld from EVERY caller until re-indexed', async () => {
		expect(ids(await allImageCandidates()).sort()).toEqual([OPEN, SHOWN, DENIED, LEGACY]);
		expect(ids(await aclFilterCandidates(SUPERUSER, await allImageCandidates()))).not.toContain(
			LEGACY,
		);
		// As a SEED too: its context would be the hybrid lexical query.
		expect(await similar(SUPERUSER, LEGACY, 'hybrid')).toEqual([]);
		// The next index pass rewrites it (img_v3 hash), and then it is served.
		await ragPool().unsafe(
			'UPDATE rag_embeddings SET source_hash = $4 WHERE section_tipo = $1 AND section_id = $2 AND model = $3',
			[SECTION, LEGACY, IMAGE_MODEL, 'img_v2-stale'],
		);
		expect(await indexer.indexRecordImages({ sectionTipo: SECTION, sectionId: LEGACY })).toBe(true);
		expect(ids(await aclFilterCandidates(SUPERUSER, await allImageCandidates()))).toContain(LEGACY);
		expect(ids(await aclFilterCandidates(control, await allImageCandidates()))).not.toContain(
			LEGACY,
		);
	});

	// RAG-01 OUTCOME (the source pin in security_audit_2026_07_23_tripwire names this test):
	// a `rag:<group>` chunk that records NO contributors cannot say what fed it and is dropped
	// even for the superuser; the same chunk naming its contributors is served (control), and
	// naming a 0-grant contributor is dropped for CONTROL.
	test('RAG-01: a group chunk with no contributors fails closed; with readable contributors it is served', async () => {
		const groupChunk = (chunkMeta: Record<string, unknown>): Candidate => ({
			sectionTipo: SECTION,
			sectionId: OPEN,
			componentTipo: 'rag:zzctxaclgroup',
			lang: 'lg-eng',
			chunkIndex: 0,
			sourceText: 'amphora',
			sourceKind: null,
			modality: null,
			egressClass: null,
			parentKey: null,
			chunkMeta,
		});
		const contributed = (...tipos: string[]) => ({
			contributors: tipos.map((componentTipo) => ({
				componentTipo,
				sectionTipos: [SECTION],
				gated: [],
			})),
		});
		expect(await aclFilterCandidates(SUPERUSER, [groupChunk({})])).toEqual([]);
		expect(await aclFilterCandidates(SUPERUSER, [groupChunk({ contributors: [] })])).toEqual([]);
		const served = await aclFilterCandidates(SUPERUSER, [groupChunk(contributed(OPEN_ROLE))]);
		expect(served.length).toBeGreaterThan(0);
		expect(ids(served)).toEqual([OPEN]);
		expect(ids(await aclFilterCandidates(control, [groupChunk(contributed(OPEN_ROLE))]))).toEqual([
			OPEN,
		]);
		expect(
			await aclFilterCandidates(control, [groupChunk(contributed(OPEN_ROLE, DENIED_ROLE))]),
		).toEqual([]);
	});

	test('the ACL chokepoint drops a row whose context holds a 0-grant role, and a pre-law row', async () => {
		const readable = await aclFilterCandidates(control, await allImageCandidates());
		expect(ids(readable).sort()).toEqual([OPEN, SHOWN]);
		expect(leaks(readable.map((hit) => hit.sourceText))).toBe(false);
	});

	test('findSimilarObjects (visual + hybrid): no hidden context reaches CONTROL', async () => {
		for (const mode of ['visual', 'hybrid'] as const) {
			const hits = await similar(control, OPEN, mode);
			expect(ids(hits)).toEqual([SHOWN]);
			expect(leaks(hits.map((hit) => hit.sourceText))).toBe(false);
		}
	});

	test('a seed whose context holds a 0-grant role is not a query (its context is the hybrid lexical query)', async () => {
		// Floor for CONTROL's `[]`: the same seed answers the superuser non-empty.
		const premise = await similar(SUPERUSER, DENIED, 'hybrid');
		expect(premise.length).toBeGreaterThan(0);
		expect(ids(premise)).toContain(SHOWN);
		expect(await similar(control, DENIED, 'hybrid')).toEqual([]);
	});

	test('searchByTextImage: no hidden context reaches CONTROL', async () => {
		const hits = await objectRetrieval.searchByTextImage(control, 'amphora', {
			sectionTipos: [SECTION],
			topK: 10,
		});
		expect(ids(hits).sort()).toEqual([OPEN, SHOWN]);
		expect(leaks(hits.map((hit) => hit.sourceText))).toBe(false);
	});

	// The lexical leg reads the image rows of the ACTIVE image model only (RDA-464), so these
	// tests name this fixture's model as the configured one.
	const withImageModel = async <T>(model: string | null, run: () => Promise<T>): Promise<T> => {
		const wanted: Record<string, string> = {
			DEDALO_RAG_MEDIA_ENABLED: model === null ? 'false' : 'true',
			DEDALO_RAG_MULTIMODAL_MODEL: model ?? '',
			DEDALO_RAG_MULTIMODAL_ENDPOINT: 'http://127.0.0.1:9/never-called',
		};
		const prior = Object.keys(wanted).map((key) => [key, process.env[key]] as const);
		Object.assign(process.env, wanted);
		try {
			return await run();
		} finally {
			for (const [key, value] of prior) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	};

	test('a RETIRED image model and a switched-off image layer are not searched (RDA-464)', async () => {
		const search = () => semanticSearch(SUPERUSER, GLYPH, 10, [SECTION]);
		// Floor: the same query finds the row while its model is the active one.
		expect((await withImageModel(IMAGE_MODEL, search)).length).toBeGreaterThan(0);
		expect(await withImageModel('zzctxacl-newer', search)).toEqual([]);
		expect(await withImageModel(null, search)).toEqual([]);
	});

	test('similar objects: the context leg searches the active image model alone (SEC7-122, RDA-1523)', async () => {
		const STALE = 946735; // indexed under the retired model only
		const RETIRED = 'zzctxacl-old';
		const retired = new DeterministicMultimodalProvider({ model: RETIRED, dimension: 64 });
		const [embedding] = await retired.embedImage(['cmNkMDg=']);
		const context = (await storedText(OPEN)) ?? '';
		expect(context).toContain('amphora');
		await createScratchRecord(SECTION, STALE);
		try {
			await upsertEmbeddingRows(
				[OPEN, STALE].map((sectionId) => ({
					sectionTipo: SECTION,
					sectionId,
					componentTipo: IMAGE_COMPONENT,
					lang: 'lg-nolan',
					chunkIndex: 0,
					provider: 'local',
					model: RETIRED,
					dimension: 64,
					embedding: embedding as number[],
					sourceHash: `rda1523-${sectionId}`,
					sourceText: context,
					tokenCount: 4,
					modality: 'image' as const,
					sourceKind: 'image_visual' as const,
					parentKey: null,
					chunkMeta: {
						media_tipo: IMAGE_COMPONENT,
						contributors: [{ componentTipo: OPEN_ROLE, sectionTipos: [SECTION], gated: [] }],
					},
				})),
			);
			const lexical = async (model: string) =>
				ids(
					await lexicalQuery('amphora', 20, { sectionTipos: [SECTION], modality: 'image', model }),
				).sort();
			expect(await lexical(IMAGE_MODEL)).toEqual(ALL_IDS);
			expect(await lexical(RETIRED)).toEqual([OPEN, STALE]);
			const hybrid = async (engine: ObjectRetrieval) =>
				ids(
					await engine.findSimilarObjects(
						SUPERUSER,
						{ sectionTipo: SECTION, sectionId: OPEN },
						{ sectionTipos: [SECTION], mode: 'hybrid', topK: 10 },
					),
				);
			const active = await hybrid(objectRetrieval);
			expect(active).toContain(SHOWN);
			expect(active).not.toContain(STALE);
			// the control: with the other model active, the same row is the only answer
			expect(await hybrid(new ObjectRetrieval(retired))).toEqual([STALE]);
		} finally {
			await deleteRecordChunks(SECTION, STALE);
			await cleanScratchRecord(SECTION, STALE);
			await dropScratchModelPartition(RETIRED);
		}
	});

	test('text search lexical leg: the hidden value is no probe (superuser finds it, CONTROL nothing)', async () => {
		const found = await withImageModel(IMAGE_MODEL, () =>
			semanticSearch(SUPERUSER, GLYPH, 10, [SECTION]),
		);
		expect(found.map((hit) => hit.section_id)).toContain(DENIED);
		// Floor for CONTROL's `[]` below: the same query over the same corpus is NOT empty.
		expect(found.length).toBeGreaterThan(0);
		const probed = await withImageModel(IMAGE_MODEL, () =>
			semanticSearch(control, GLYPH, 10, [SECTION]),
		);
		expect(probed).toEqual([]);
	});
});
