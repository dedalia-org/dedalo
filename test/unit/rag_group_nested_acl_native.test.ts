/**
 * RCY-087 — a group chunk's DECLARED NESTED ddos are gated at their own section.
 *
 * A `rag:<group>` document is composed at index time under the system principal;
 * a nested entry of the group map (`{tipo:'dd812', section_tipo:'dd810',
 * parent:'rsc138'}`) pulls TARGET-section text into the host record's chunk. The
 * human read gates such a declared nested ddo at its declared section
 * (ddoIsAuthorized). The retrieval ACL checked only the host section and the
 * top-level components, so a role denied the nested component still matched the
 * target text lexically and read it as the hit's `snippet`.
 *
 * The law: the indexer records every declared nested pair in
 * `chunk_meta.contributors[].gated`; aclGate requires ddoIsAuthorized on each
 * (all or nothing); a group row without the record (indexed before the law)
 * is withheld from everyone until re-indexed.
 *
 * THE SITUATION (generic `test` TLD, no ontology node): test2 scratch records in
 * the read-door CONTROL persona's project. CONTROL reads test52, holds 0 on
 * test162 (asserted, so the gate cannot pass vacuously). Rows are planted in the
 * real store with the deterministic text provider; every row carries the same
 * lexical token, so the lexical leg matches all of them.
 *     OPEN    nested pair test52 @ test2   — readable
 *     DENIED  nested pair test162 @ test2  — CONTROL holds 0
 *     LEGACY  contributors without `gated` — a pre-law row
 *   CROSS-SECTION pairs (RCZ-291) — the pair's own section decides, not the host's:
 *     CROSS_DENIED   host test3, pair test54 @ test2 — 0 there, 1 on the host
 *     CROSS_OPEN     host test2, pair test54 @ test3 — 1 there, 0 on the host
 *
 * Mutants (red here): the nested check off → CONTROL matches DENIED; a row without
 * `gated` admitted → LEGACY; a pair judged at `candidate.sectionTipo` → both CROSS legs.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { runAsk } from '../../src/ai/rag/ask.ts';
import { DeterministicHashProvider } from '../../src/ai/rag/embedding_provider.ts';
import { StubLlmProvider } from '../../src/ai/rag/llm_provider.ts';
import { PassThroughReranker } from '../../src/ai/rag/reranker.ts';
import { retrievePassages, semanticSearch } from '../../src/ai/rag/retrieval.ts';
import type { EmbeddingRow } from '../../src/ai/rag/types.ts';
import { deleteRecordChunks, upsertEmbeddingRows } from '../../src/ai/rag/vector_store.ts';
import {
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	DOOR_CONTROL_USER_ID,
	doorProjectLocator,
	installReadDoorIdentityFixture,
	removeReadDoorIdentityFixture,
} from '../helpers/read_door_identity_fixture.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const PRIOR_RAG_ENABLED = process.env.DEDALO_RAG_ENABLED;
process.env.DEDALO_RAG_ENABLED = 'true';
const PRIOR_EMBEDDING_PROVIDER = process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
process.env.DEDALO_RAG_EMBEDDING_PROVIDER = 'deterministic';

const SECTION = 'test2';
const FILTER = 'test41';
const TOP_LEVEL = 'test52'; // CONTROL = 1 — the group's top-level relation stand-in
const READABLE_NESTED = 'test52';
const DENIED_NESTED = 'test162'; // CONTROL = 0
const GROUP_TIPO = 'rag:zznested';
const TOKEN = 'zznestedaclglyph';

const OPEN = 946751;
const DENIED = 946752;
const LEGACY = 946753;
const ALL_IDS = [OPEN, DENIED, LEGACY];

/** A component CONTROL reads on test3 and holds 0 on at test2. */
const CROSS_COMPONENT = 'test54';
const CROSS_DENIED = { host: 'test3', hostFilter: 'test101', pairSection: 'test2', id: 946754 };
const CROSS_OPEN = { host: 'test2', hostFilter: FILTER, pairSection: 'test3', id: 946755 };
const CROSS = [CROSS_DENIED, CROSS_OPEN];

/** Chunks that quote a LINKED record (SEC7-026/028, RDA-924): the record decides, not the schema. */
const TARGET_GROUP = 'zztarget';
const OUTSIDE_TARGET = 946759; // a record of no project of CONTROL's
const QUOTES_READABLE = 946756;
const QUOTES_OUTSIDE = 946757;
const QUOTES_UNNAMED = 946758; // text of another section, no word on whose record
const QUOTING = [QUOTES_READABLE, QUOTES_OUTSIDE, QUOTES_UNNAMED];

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const textProvider = new DeterministicHashProvider();
let control: Principal;

function contributorsFor(id: number): unknown[] {
	const base = { componentTipo: TOP_LEVEL, sectionTipos: [SECTION] };
	if (id === LEGACY) return [base];
	const nested = id === DENIED ? DENIED_NESTED : READABLE_NESTED;
	return [{ ...base, gated: [{ sectionTipo: SECTION, componentTipo: nested }] }];
}

/**
 * The cross-section rows: same text, the one nested pair on ANOTHER section, reached
 * through the other row's record. A cross-section chunk that does not name the records
 * it was resolved from is withheld from everyone (SEC7-026/028).
 */
function crossRow(cross: (typeof CROSS)[number], embedding: number[]): EmbeddingRow {
	return {
		...groupRow(cross.id, embedding),
		sectionTipo: cross.host,
		componentTipo: 'rag:zzcross',
		chunkMeta: {
			contributors: [
				{
					componentTipo: TOP_LEVEL,
					sectionTipos: [cross.host],
					gated: [{ sectionTipo: cross.pairSection, componentTipo: CROSS_COMPONENT }],
					targetRecords: CROSS.filter((other) => other.host === cross.pairSection).map((other) => ({
						sectionTipo: other.host,
						sectionId: other.id,
					})),
				},
			],
		},
	};
}

function groupRow(sectionId: number, embedding: number[]): EmbeddingRow {
	return {
		sectionTipo: SECTION,
		sectionId,
		componentTipo: GROUP_TIPO,
		lang: 'lg-eng',
		chunkIndex: 0,
		provider: textProvider.name,
		model: textProvider.model,
		dimension: embedding.length,
		embedding,
		sourceHash: `rcy087-${sectionId}`,
		sourceText: `## Mint\nCeca nested target text ${TOKEN}`,
		tokenCount: 6,
		modality: 'text',
		sourceKind: 'text',
		egressClass: 'public',
		parentKey: null,
		chunkMeta: { contributors: contributorsFor(sectionId) },
	};
}

function quotingRow(id: number, embedding: number[]): EmbeddingRow {
	const target = { sectionTipo: SECTION, sectionId: id === QUOTES_OUTSIDE ? OUTSIDE_TARGET : OPEN };
	const readable = {
		componentTipo: TOP_LEVEL,
		sectionTipos: id === QUOTES_UNNAMED ? [SECTION, 'test3'] : [SECTION],
		gated: [{ sectionTipo: SECTION, componentTipo: READABLE_NESTED }],
	};
	return {
		...groupRow(id, embedding),
		componentTipo: `rag:${TARGET_GROUP}`,
		chunkMeta: {
			contributors: [id === QUOTES_UNNAMED ? readable : { ...readable, targetRecords: [target] }],
		},
	};
}

async function sweep(): Promise<void> {
	for (const id of [...ALL_IDS, ...QUOTING, OUTSIDE_TARGET]) {
		await deleteRecordChunks(SECTION, id);
		await cleanScratchRecord(SECTION, id);
	}
	for (const { host, id } of CROSS) {
		await deleteRecordChunks(host, id);
		await cleanScratchRecord(host, id);
	}
}

beforeAll(async () => {
	await assertTestDatabase('rag_group_nested_acl_native');
	await installReadDoorIdentityFixture();
	await sweep();
	await createScratchRecord(SECTION, OUTSIDE_TARGET);
	for (const id of [...ALL_IDS, ...QUOTING]) {
		await createScratchRecord(SECTION, id, {
			relation: { [FILTER]: [{ ...doorProjectLocator(), from_component_tipo: FILTER }] },
		});
	}
	for (const { host, hostFilter, id } of CROSS) {
		await createScratchRecord(host, id, {
			relation: { [hostFilter]: [{ ...doorProjectLocator(), from_component_tipo: hostFilter }] },
		});
	}
	const [vector] = await textProvider.embed([`Ceca nested target text ${TOKEN}`]);
	if (!vector) throw new Error('rcy087 fixture: provider returned no vector');
	await upsertEmbeddingRows([
		...ALL_IDS.map((id) => groupRow(id, vector)),
		...CROSS.map((cross) => crossRow(cross, vector)),
		...QUOTING.map((id) => quotingRow(id, vector)),
	]);
	control = await resolvePrincipal(DOOR_CONTROL_USER_ID);
});

afterAll(async () => {
	await sweep();
	await removeReadDoorIdentityFixture();
	if (PRIOR_RAG_ENABLED === undefined) delete process.env.DEDALO_RAG_ENABLED;
	else process.env.DEDALO_RAG_ENABLED = PRIOR_RAG_ENABLED;
	if (PRIOR_EMBEDDING_PROVIDER === undefined) delete process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
	else process.env.DEDALO_RAG_EMBEDDING_PROVIDER = PRIOR_EMBEDDING_PROVIDER;
});

const idsOf = async (principal: Principal, group = 'zznested') =>
	(await semanticSearch(principal, TOKEN, 10, [SECTION], group))
		.map((hit) => hit.section_id)
		.sort();

describe('RCY-087 — declared nested ddos gate a group chunk', () => {
	test('the situation is real: CONTROL reads the host + top-level component, holds 0 on the denied nested one', async () => {
		expect(await getPermissions(control, SECTION, SECTION)).toBeGreaterThanOrEqual(1);
		expect(await getPermissions(control, SECTION, TOP_LEVEL)).toBeGreaterThanOrEqual(1);
		expect(await getPermissions(control, SECTION, DENIED_NESTED)).toBe(0);
	});

	test('the superuser matches every post-law row (the fixture is searchable) — and never a pre-law one', async () => {
		expect(await idsOf(SUPERUSER)).toEqual([OPEN, DENIED]);
	});

	test('CONTROL matches the readable nested row only: no hit, no snippet, from the denied target component', async () => {
		const hits = await semanticSearch(control, TOKEN, 10, [SECTION], 'zznested');
		expect(hits.map((hit) => hit.section_id)).toEqual([OPEN]);
		expect(hits.every((hit) => hit.section_id !== DENIED)).toBe(true);
	});

	test('a nested pair is judged at ITS section: a grant on the host neither opens nor closes it', async () => {
		// the contrast is live, both ways round
		expect(await getPermissions(control, 'test3', CROSS_COMPONENT)).toBeGreaterThanOrEqual(1);
		expect(await getPermissions(control, 'test2', CROSS_COMPONENT)).toBe(0);
		const crossIds = async (principal: Principal) =>
			(await semanticSearch(principal, TOKEN, 10, ['test2', 'test3'], 'zzcross'))
				.map((hit) => hit.section_id)
				.sort();
		expect(await crossIds(SUPERUSER)).toEqual([CROSS_DENIED.id, CROSS_OPEN.id]);
		expect(await crossIds(control)).toEqual([CROSS_OPEN.id]);
	});

	test('a group row indexed before the law (no `gated` record) is withheld from everyone', async () => {
		expect(await idsOf(SUPERUSER)).not.toContain(LEGACY);
		expect(await idsOf(control)).not.toContain(LEGACY);
	});
});

/**
 * RDA-500/562 — the ACL judges what the ranking returned, so WHAT is ranked and HOW MUCH of
 * it decide whether a caller with little access finds what they may read.
 */
describe('RDA-500/562 — a caller finds what they may read below what they may not', () => {
	const CROWD_GROUP = 'zzcrowd';
	const MIXED = 946760;
	/** Records with no project, all nearer to the query than READABLE. */
	const HIDDEN = Array.from({ length: 60 }, (_, i) => 946761 + i);
	const READABLE = 946830;
	const CROWD_IDS = [MIXED, ...HIDDEN, READABLE];
	const QUERY = 'ceca antigua';

	const crowdRow = async (
		id: number,
		chunkIndex: number,
		text: string,
		nested: string,
		meta: Record<string, unknown> = {},
	): Promise<EmbeddingRow> => {
		const [vector] = await textProvider.embed([text]);
		return {
			...groupRow(id, vector as number[]),
			componentTipo: `rag:${CROWD_GROUP}`,
			chunkIndex,
			sourceText: text,
			sourceHash: `crowd-${id}-${chunkIndex}`,
			chunkMeta: {
				...meta,
				contributors: [
					{
						componentTipo: TOP_LEVEL,
						sectionTipos: [SECTION],
						gated: [{ sectionTipo: SECTION, componentTipo: nested }],
					},
				],
			},
		};
	};
	const sweepCrowd = async () => {
		for (const id of CROWD_IDS) {
			await deleteRecordChunks(SECTION, id);
			await cleanScratchRecord(SECTION, id);
		}
	};

	beforeAll(async () => {
		await sweepCrowd();
		for (const id of CROWD_IDS) {
			const inProject = !HIDDEN.includes(id);
			await createScratchRecord(
				SECTION,
				id,
				inProject
					? { relation: { [FILTER]: [{ ...doorProjectLocator(), from_component_tipo: FILTER }] } }
					: {},
			);
		}
	});
	afterAll(sweepCrowd);

	test('a record whose BEST chunk is unreadable is answered by its readable one', async () => {
		await upsertEmbeddingRows([
			await crowdRow(MIXED, 0, QUERY, DENIED_NESTED),
			await crowdRow(MIXED, 1, `${QUERY} con más palabras`, READABLE_NESTED, {
				tcIn: '00:01:02',
				page: 4,
			}),
		]);
		const snippet = async (principal: Principal) =>
			(await semanticSearch(principal, QUERY, 5, [SECTION], CROWD_GROUP)).map((hit) => [
				hit.section_id,
				hit.snippet,
				hit.tc_in,
				hit.page,
			]);
		expect(await snippet(SUPERUSER)).toEqual([[MIXED, QUERY, undefined, undefined]]);
		// The hit says where its text stands (RDA-547).
		expect(await snippet(control)).toEqual([[MIXED, `${QUERY} con más palabras`, '00:01:02', 4]]);
		// `ask` gives the model the position, and answers it in the provenance.
		const llm = new StubLlmProvider();
		const answer = await runAsk(
			{ principal: control, query: QUERY, sectionTipos: [SECTION], topK: 5 },
			{
				llm,
				reranker: new PassThroughReranker(),
				egress: () => 'public',
				contributorEgress: () => 'public',
				systemPrompt: () => 'system',
				reserveGeneration: async () => {},
			},
		);
		expect(llm.calls[0]?.context).toContain('[source_0 tc=00:01:02 page=4]');
		expect(answer.provenance[0]).toMatchObject({ tc_in: '00:01:02', page: 4 });
		await deleteRecordChunks(SECTION, MIXED);
	});

	test('a readable match below a full window of unreadable ones is found', async () => {
		await upsertEmbeddingRows([
			...(await Promise.all(HIDDEN.map((id) => crowdRow(id, 0, QUERY, READABLE_NESTED)))),
			await crowdRow(READABLE, 0, `${QUERY} del valle del río`, READABLE_NESTED),
		]);
		// Premise: the first window (20 rows a leg) holds hidden records only.
		const top = await semanticSearch(SUPERUSER, QUERY, 20, [SECTION], CROWD_GROUP);
		expect(top.length).toBe(20);
		expect(top.map((hit) => hit.section_id)).not.toContain(READABLE);
		const found = await semanticSearch(control, QUERY, 5, [SECTION], CROWD_GROUP);
		expect(found.map((hit) => hit.section_id)).toEqual([READABLE]);
		const passages = await retrievePassages(control, QUERY, 5, [SECTION], CROWD_GROUP);
		expect(passages.map((hit) => hit.section_id)).toEqual([READABLE]);
	});
});

describe('SEC7-026/028 — a chunk that quotes a linked record is judged by that record (RDA-924)', () => {
	test('a target outside the caller’s projects withholds the chunk; the superuser reads it', async () => {
		expect(await idsOf(control, TARGET_GROUP)).toEqual([QUOTES_READABLE]);
		expect(await idsOf(SUPERUSER, TARGET_GROUP)).toEqual([QUOTES_READABLE, QUOTES_OUTSIDE]);
	});

	test('the passages answer alike, and text of another section with no named record is for nobody', async () => {
		for (const [principal, ids] of [
			[control, [QUOTES_READABLE]],
			[SUPERUSER, [QUOTES_READABLE, QUOTES_OUTSIDE]],
		] as const) {
			const passages = await retrievePassages(principal, TOKEN, 10, [SECTION], TARGET_GROUP);
			expect(passages.map((passage) => passage.section_id).sort()).toEqual([...ids]);
		}
	});
});
