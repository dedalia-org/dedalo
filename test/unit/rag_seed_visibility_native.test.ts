/**
 * RCD-07 — a SEED is a record read, so it is gated like one.
 *
 * similar_to / similar_objects / characterize_object take a caller-named seed
 * `{section_tipo, section_id}` and read its STORED vectors as the query. Before
 * this gate only the NEIGHBOURS passed the ACL: a caller could name a record
 * outside their project scope (or one whose indexed component they hold level 0
 * on) and get its neighbours back — a non-empty answer proves the record
 * exists, and the neighbours + per-hit similarity disclose what it is about.
 *
 * THE SITUATION (built here, on the generic `test` TLD; no ontology node):
 *   test2 scratch records 946711-946715 in matrix_test, written by
 *   createScratchRecord. IN-scope records carry the read-door fixture's project
 *   on test2's filter (test41); the HIDDEN seed carries none.
 *     946711 SEED_HIDDEN   no project              — out of CONTROL's scope
 *     946712 NEAR          project                — the neighbour CONTROL may read
 *     946713 SEED_SHOWN    project                — the positive half of every pair
 *     946714 SEED_DENIED   project, but its chunk is built from a component
 *                          CONTROL holds 0 on (text: contributor test91;
 *                          image: component test100)
 *     946715 UNINDEXED     never written to the store — the "no vectors" shape
 *   Vectors are written straight into the suite RAG store (upsertEmbeddingRows,
 *   its own write door): text under the private facet `rag:zzseedvis` (so the
 *   dense legs see ONLY these rows), images under a private model partition
 *   `zzseedvis-mm` (dropped after). All share one vector, so every seed's
 *   nearest neighbour is NEAR.
 *
 * Personas: the read-door fixture's CONTROL (non-admin, test2=1, test2.test52=1,
 * test2.test99=1, scoped to project 937021) and the superuser (the proof that
 * the hidden seed IS indexed and HAS neighbours — without it "empty" could be a
 * broken fixture).
 *
 * THE DOORS (RDA-1539 / RDA-1595), last describe: every dd_rag_api action that emits
 * records, called AS THE DOOR IS (`ragApiActions.<action>`) by a scoped non-admin and by
 * the superuser over the same corpus. SEED_HIDDEN is then the out-of-project
 * NEIGHBOUR, present for the superuser and absent for the reader. The reader is this
 * file's own identity (its project is on every in-scope record too), for `ask` needs a
 * tool grant. Two more records hold a role as a LINK:
 *     946716 LINKED        project                — test80 → the hidden term
 *     946712 NEAR                                 — test80 → the shown term
 *     test3/946717, test3/946718                  — the terms (in / out of project)
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { ragApiActions } from '../../src/ai/rag/api.ts';
import { RagCharacterizer } from '../../src/ai/rag/characterizer.ts';
import { RagConfig } from '../../src/ai/rag/config.ts';
import { DeterministicHashProvider } from '../../src/ai/rag/embedding_provider.ts';
import { DeterministicMultimodalProvider } from '../../src/ai/rag/multimodal_embedding_provider.ts';
import { ObjectRetrieval } from '../../src/ai/rag/object_retrieval.ts';
import { similarTo } from '../../src/ai/rag/retrieval.ts';
import type { EmbeddingRow } from '../../src/ai/rag/types.ts';
import { deleteRecordChunks, upsertEmbeddingRows } from '../../src/ai/rag/vector_store.ts';
import { config } from '../../src/config/config.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import {
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	type AiSpendLimitSnapshot,
	AMPLE_AI_SPEND_LIMITS,
	restoreAiSpendLimits,
	setAiSpendLimits,
	sweepAiSpendLedger,
} from '../helpers/ai_spend_ledger.ts';
import { profileIdentities } from '../helpers/profile_identities.ts';
import { dropScratchModelPartition } from '../helpers/rag_scratch_partition.ts';
import {
	DOOR_CONTROL_USER_ID,
	doorProjectLocator,
	installReadDoorIdentityFixture,
	removeReadDoorIdentityFixture,
} from '../helpers/read_door_identity_fixture.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

process.env.DEDALO_RAG_ENABLED = 'true';
// similarTo resolves its provider from config (no seam): pin the offline one so
// its model (the store partition key) is the one the rows below are written under.
const PRIOR_EMBEDDING_PROVIDER = process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
process.env.DEDALO_RAG_EMBEDDING_PROVIDER = 'deterministic';

const SECTION = 'test2';
const FILTER = 'test41';
const TEXT_COMPONENT = 'test52';
const IMAGE_COMPONENT = 'test99';
/** Components CONTROL holds level 0 on (asserted in the first test). */
const DENIED_TEXT_COMPONENT = 'test91';
const DENIED_IMAGE_COMPONENT = 'test100';
const GROUP = 'zzseedvis';
const GROUP_TIPO = `rag:${GROUP}`;
const IMAGE_MODEL = 'zzseedvis-mm';
const LEXICAL_TOKEN = 'zzseedvisglyph';

const SEED_HIDDEN = 946711;
const NEAR = 946712;
const SEED_SHOWN = 946713;
const SEED_DENIED = 946714;
const UNINDEXED = 946715;
const LINKED = 946716;
const ALL_IDS = [SEED_HIDDEN, NEAR, SEED_SHOWN, SEED_DENIED, UNINDEXED, LINKED];
const IN_SCOPE = new Set([NEAR, SEED_SHOWN, SEED_DENIED, LINKED]);

/** The linked role: test80 (a portal) shows test52 of the test3 record it points at. */
const TERM_SECTION = 'test3';
const TERM_FILTER = 'test101';
const LINK_ROLE = 'test80';
const TERM_SHOWN = 946717;
const TERM_HIDDEN = 946718;
/** The language the door reads a role in. */
const ROLE_LANG = config.menu.projectsDefaultLangs[0] as string;
const TERMS = new Map([
	[TERM_SHOWN, 'rcd07 shown term'],
	[TERM_HIDDEN, 'rcd07 hidden term'],
]);
const LINKS = new Map([
	[NEAR, TERM_SHOWN],
	[LINKED, TERM_HIDDEN],
]);

const READER_PROJECT = 946781;
const doorIdentity = profileIdentities('zzseedvis', {
	reader: {
		userId: 946761,
		project: READER_PROJECT,
		grants: [
			[SECTION, SECTION, 1],
			[SECTION, TEXT_COMPONENT, 1],
			[SECTION, IMAGE_COMPONENT, 1],
			[SECTION, LINK_ROLE, 1],
			[TERM_SECTION, TERM_SECTION, 1],
			[TERM_SECTION, TEXT_COMPONENT, 1],
		],
		tools: ['tool_rag'],
	},
});
let reader: Principal;
let limits: AiSpendLimitSnapshot[] = [];

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
let control: Principal;

const textProvider = new DeterministicHashProvider();
const imageProvider = new DeterministicMultimodalProvider({ model: IMAGE_MODEL, dimension: 64 });
const objectRetrieval = new ObjectRetrieval(imageProvider);

type Ctx = { requestId: string; session: { userId: number } | null; principal?: Principal };
const rqo = (options: Record<string, unknown>): Rqo => ({ options }) as unknown as Rqo;
const ctx = (principal: Principal): Ctx => ({ requestId: 'rcd07', session: null, principal });

function row(
	sectionId: number,
	modality: 'text' | 'image',
	embedding: number[],
	componentTipo: string,
	chunkMeta: Record<string, unknown>,
): EmbeddingRow {
	return {
		sectionTipo: SECTION,
		sectionId,
		componentTipo,
		lang: modality === 'text' ? 'lg-eng' : 'lg-nolan',
		chunkIndex: 0,
		provider: modality === 'text' ? textProvider.name : 'local',
		model: modality === 'text' ? textProvider.model : IMAGE_MODEL,
		dimension: embedding.length,
		embedding,
		sourceHash: `rcd07-${sectionId}-${modality}`,
		sourceText: `bronze coin rider ${LEXICAL_TOKEN}`,
		tokenCount: 4,
		modality,
		sourceKind: modality === 'text' ? 'text' : 'image_visual',
		egressClass: 'public',
		parentKey: null,
		chunkMeta,
	};
}

const ownContributor = (componentTipo: string) => ({
	componentTipo,
	sectionTipos: [SECTION],
	gated: [],
	targetRecords: [],
});

async function sweep(): Promise<void> {
	for (const id of ALL_IDS) {
		await deleteRecordChunks(SECTION, id);
		await cleanScratchRecord(SECTION, id);
	}
	for (const id of TERMS.keys()) await cleanScratchRecord(TERM_SECTION, id);
}

/** The filter value of a record both non-admin personas hold the project of. */
const bothProjects = (filter: string) =>
	[doorProjectLocator(), doorProjectLocator(READER_PROJECT)].map((locator, index) => ({
		...locator,
		id: index + 1,
		from_component_tipo: filter,
	}));

/** The relation column of one test2 record: its projects and its linked role. */
function relationsOf(id: number): Record<string, unknown[]> {
	const target = LINKS.get(id);
	return {
		...(IN_SCOPE.has(id) ? { [FILTER]: bothProjects(FILTER) } : {}),
		...(target === undefined
			? {}
			: {
					[LINK_ROLE]: [
						{
							id: 1,
							type: 'dd151',
							section_tipo: TERM_SECTION,
							section_id: target,
							from_component_tipo: LINK_ROLE,
						},
					],
				}),
	};
}

beforeAll(async () => {
	await assertTestDatabase('rag_seed_visibility_native');
	await installReadDoorIdentityFixture();
	await sweep();
	for (const id of ALL_IDS) {
		await createScratchRecord(SECTION, id, {
			string: { [TEXT_COMPONENT]: [{ id: 1, lang: 'lg-eng', value: 'rcd07 scratch' }] },
			relation: relationsOf(id),
		});
	}
	for (const [id, term] of TERMS) {
		await createScratchRecord(TERM_SECTION, id, {
			string: { [TEXT_COMPONENT]: [{ id: 1, lang: ROLE_LANG, value: term }] },
			relation: id === TERM_SHOWN ? { [TERM_FILTER]: bothProjects(TERM_FILTER) } : {},
		});
	}
	const [textVector] = await textProvider.embed(['bronze coin rider']);
	const [imageVector] = await imageProvider.embedTextForImageSearch(['bronze coin rider']);
	if (!textVector || !imageVector) throw new Error('rcd07 fixture: provider returned no vector');
	const rows: EmbeddingRow[] = [];
	for (const id of [SEED_HIDDEN, NEAR, SEED_SHOWN, SEED_DENIED, LINKED]) {
		const textContributor = id === SEED_DENIED ? DENIED_TEXT_COMPONENT : TEXT_COMPONENT;
		rows.push(
			row(id, 'text', textVector, GROUP_TIPO, {
				contributors: [ownContributor(textContributor)],
			}),
			row(id, 'image', imageVector, id === SEED_DENIED ? DENIED_IMAGE_COMPONENT : IMAGE_COMPONENT, {
				view: 'obverse',
			}),
		);
	}
	await upsertEmbeddingRows(rows);
	control = await resolvePrincipal(DOOR_CONTROL_USER_ID);
	({ reader } = await doorIdentity.install());
	for (const { userId } of [SUPERUSER, reader]) {
		limits.push(await setAiSpendLimits({ userId }, AMPLE_AI_SPEND_LIMITS));
	}
});

afterAll(async () => {
	await sweep();
	await dropScratchModelPartition(IMAGE_MODEL);
	await removeReadDoorIdentityFixture();
	await restoreAiSpendLimits(limits);
	limits = [];
	await sweepAiSpendLedger([SUPERUSER.userId, 946761]);
	await doorIdentity.sweep();
	delete process.env.DEDALO_RAG_ENABLED;
	if (PRIOR_EMBEDDING_PROVIDER === undefined) delete process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
	else process.env.DEDALO_RAG_EMBEDDING_PROVIDER = PRIOR_EMBEDDING_PROVIDER;
});

const textNeighbours = async (principal: Principal, seed: number) =>
	(await similarTo(principal, SECTION, seed, 10, [SECTION], GROUP)).map((hit) => hit.section_id);

const imageNeighbours = async (principal: Principal, seed: number, mode: 'visual' | 'hybrid') =>
	(
		await objectRetrieval.findSimilarObjects(
			principal,
			{ sectionTipo: SECTION, sectionId: seed },
			{ sectionTipos: [SECTION], mode, topK: 10 },
		)
	).map((hit) => hit.sectionId);

describe('RCD-07 — the seed of a similarity search is ACL-gated', () => {
	test('the contrast is live: CONTROL reads test2 + its media/text, not test91/test100', async () => {
		expect(control).toMatchObject({ isGlobalAdmin: false });
		expect(await getPermissions(control, SECTION, SECTION)).toBe(1);
		expect(await getPermissions(control, SECTION, TEXT_COMPONENT)).toBe(1);
		expect(await getPermissions(control, SECTION, IMAGE_COMPONENT)).toBe(1);
		expect(await getPermissions(control, SECTION, DENIED_TEXT_COMPONENT)).toBe(0);
		expect(await getPermissions(control, SECTION, DENIED_IMAGE_COMPONENT)).toBe(0);
	});

	test('the hidden seed IS indexed and HAS neighbours (superuser) — empty below is not a broken fixture', async () => {
		expect(await textNeighbours(SUPERUSER, SEED_HIDDEN)).toContain(NEAR);
		expect(await imageNeighbours(SUPERUSER, SEED_HIDDEN, 'visual')).toContain(NEAR);
		expect(await imageNeighbours(SUPERUSER, SEED_DENIED, 'visual')).toContain(NEAR);
	});

	test('similarTo: an in-scope seed finds NEAR; an out-of-scope seed finds NOTHING', async () => {
		expect(await textNeighbours(control, SEED_SHOWN)).toContain(NEAR);
		expect(await textNeighbours(control, SEED_HIDDEN)).toEqual([]);
	});

	test('similarTo: a seed chunk built from a component the caller holds 0 on is not a query', async () => {
		expect(await textNeighbours(control, SEED_DENIED)).toEqual([]);
	});

	test('findSimilarObjects (visual + hybrid): same pair', async () => {
		for (const mode of ['visual', 'hybrid'] as const) {
			expect(await imageNeighbours(control, SEED_SHOWN, mode)).toContain(NEAR);
			expect(await imageNeighbours(control, SEED_HIDDEN, mode)).toEqual([]);
			expect(await imageNeighbours(control, SEED_DENIED, mode)).toEqual([]);
		}
	});

	test('characterize: a hidden seed considers no neighbours; a shown one does', async () => {
		const characterizer = new RagCharacterizer({
			config: {
				getCompareScope: async () => [SECTION],
				getContextMetadata: async () => ({ typology: TEXT_COMPONENT }),
			},
			objectRetrieval,
			roleReader: async (_role, componentTipo) => ({
				kind: 'categorical',
				value: 'denarius',
				contributor: ownContributor(componentTipo),
			}),
		});
		const shown = await characterizer.characterize(control, {
			sectionTipo: SECTION,
			sectionId: SEED_SHOWN,
		});
		expect(shown.neighboursConsidered).toBeGreaterThan(0);
		const hidden = await characterizer.characterize(control, {
			sectionTipo: SECTION,
			sectionId: SEED_HIDDEN,
		});
		expect(hidden.neighboursConsidered).toBe(0);
		expect(hidden.proposals).toEqual({});
	});

	test('similar_to door: an out-of-scope seed answers BYTE-IDENTICAL to an unindexed record (no oracle)', async () => {
		const call = async (seed: number) =>
			(
				await ragApiActions.similar_to(
					rqo({ section_tipo: SECTION, section_id: seed, group: GROUP, limit: 10 }),
					ctx(control),
				)
			).body;
		const shown = await call(SEED_SHOWN);
		expect((shown.data as { section_id: number }[]).map((hit) => hit.section_id)).toContain(NEAR);
		const hidden = await call(SEED_HIDDEN);
		const unindexed = await call(UNINDEXED);
		expect(hidden.data).toEqual([]);
		expect(JSON.stringify({ ...hidden, request_id: null })).toBe(
			JSON.stringify({ ...unindexed, request_id: null }),
		);
	});
});

/**
 * The image doors' environment: this fixture's model as the configured one, its sidecar
 * answered in the process with the one shared vector. Nothing reaches a socket.
 */
async function withImageLayer<T>(run: () => Promise<T>): Promise<T> {
	const wanted: Record<string, string> = {
		DEDALO_RAG_MEDIA_ENABLED: 'true',
		DEDALO_RAG_MULTIMODAL_MODEL: IMAGE_MODEL,
		DEDALO_RAG_MULTIMODAL_ENDPOINT: 'http://127.0.0.1:9/zzseedvis',
	};
	const prior = Object.keys(wanted).map((key) => [key, process.env[key]] as const);
	const embeddings = await imageProvider.embedTextForImageSearch(['bronze coin rider']);
	const sidecar = spyOn(globalThis, 'fetch').mockImplementation((async () =>
		Response.json({ embeddings })) as unknown as typeof fetch);
	const roles = spyOn(RagConfig.prototype, 'getContextMetadata').mockImplementation(async () => ({
		typology: LINK_ROLE,
	}));
	Object.assign(process.env, wanted);
	try {
		return await run();
	} finally {
		sidecar.mockRestore();
		roles.mockRestore();
		for (const [key, value] of prior) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

describe('every record door answers a scoped non-admin within the project (RDA-1595)', () => {
	const QUERY = 'bronze coin rider';
	const query = { query: QUERY, section_tipo: [SECTION], limit: 50 };
	const seed = {
		section_tipo: SECTION,
		section_id: SEED_SHOWN,
		compare_scope: [SECTION],
		limit: 50,
	};
	type Answer = { body: Record<string, unknown> };
	type Row = { section_id: number };
	const rows = ({ body }: Answer): number[] => (body.data as Row[]).map((row) => row.section_id);

	/** door → the ids it answers `principal` with. */
	const doors: Record<string, (principal: Principal) => Promise<number[]>> = {
		semantic_search: async (principal) =>
			rows(await ragApiActions.semantic_search(rqo({ ...query, group: GROUP }), ctx(principal))),
		retrieve: async (principal) =>
			rows(await ragApiActions.retrieve(rqo({ ...query, group: GROUP }), ctx(principal))),
		get_agent_context: async (principal) =>
			rows(await ragApiActions.get_agent_context(rqo({ ...query, group: GROUP }), ctx(principal))),
		similar_to: async (principal) =>
			rows(await ragApiActions.similar_to(rqo({ ...seed, group: GROUP }), ctx(principal))),
		ask: async (principal) => {
			const { body } = await ragApiActions.ask(rqo(query), ctx(principal));
			const { citations, provenance } = body.data as { citations: Row[]; provenance: Row[] };
			expect(citations.length).toBeGreaterThan(0);
			return [...citations, ...provenance].map((row) => Number(row.section_id));
		},
		similar_objects: async (principal) =>
			rows(await ragApiActions.similar_objects(rqo(seed), ctx(principal))),
		search_by_text_image: async (principal) =>
			rows(await ragApiActions.search_by_text_image(rqo(query), ctx(principal))),
	};

	for (const [door, answer] of Object.entries(doors)) {
		test(`${door}: the out-of-project record reaches the superuser and not the reader`, async () => {
			expect(reader).toMatchObject({ isGlobalAdmin: false });
			const seen = await withImageLayer(async () => ({
				root: await answer(SUPERUSER),
				reader: await answer(reader),
			}));
			expect(seen.root).toContain(SEED_HIDDEN);
			expect(seen.reader).toContain(NEAR);
			expect(seen.reader).not.toContain(SEED_HIDDEN);
		});
	}

	test('characterize_object: neither an out-of-project neighbour nor a term linked from one (RDA-1539)', async () => {
		const characterize = async (principal: Principal) => {
			const { body } = await ragApiActions.characterize_object(rqo(seed), ctx(principal));
			const { neighboursConsidered, proposals } = body.data as {
				neighboursConsidered: number;
				proposals: { typology?: { distribution: { value: string }[] } };
			};
			const terms = proposals.typology?.distribution.map((share) => share.value) ?? [];
			return { neighboursConsidered, terms: terms.sort() };
		};
		const seen = await withImageLayer(async () => ({
			root: await characterize(SUPERUSER),
			reader: await characterize(reader),
		}));
		// root: NEAR, LINKED, SEED_HIDDEN and SEED_DENIED; the reader reads the first two
		expect(seen.root).toEqual({ neighboursConsidered: 4, terms: [...TERMS.values()].sort() });
		expect(seen.reader).toEqual({
			neighboursConsidered: 2,
			terms: [TERMS.get(TERM_SHOWN) as string],
		});
	});
});
