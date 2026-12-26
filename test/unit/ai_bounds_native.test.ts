/**
 * Gate: the AI request bounds (src/ai/bounds.ts) hold at every door that takes
 * a caller- or model-sized number, under ADVERSARIAL sizes.
 *
 *  - RCX-028: an agent turn executes at most DEDALO_AGENT_MAX_TOOL_CALLS_PER_TURN
 *    calls (the rest answered is_error, never run), at most
 *    DEDALO_AGENT_TOOL_CONCURRENCY at once, and feeds back no result over
 *    AGENT_TOOL_RESULT_MAX_CHARS; a configured value past the hard ceiling is
 *    clamped.
 *
 *  - RCX-029: a cluster run asks each node's image neighbours for at most
 *    CLUSTER_NEIGHBOUR_TOP_K_MAX, whatever `neighbour_top_k` says.
 *  - RCX-033: a seed record's stored vectors come back bounded
 *    (DEDALO_RAG_SIMILAR_MAX_SEEDS) — request lang first, the first chunk of
 *    every text before any second one.
 *  - every vector-store query returns at most VECTOR_QUERY_ROW_CEILING rows,
 *    whatever LIMIT a caller computed.
 *
 * No provider, no network: a scripted provider; unknown tool names keep the
 * calls off the database. The store legs write rows straight into the suite
 * RAG store under a private model partition (`zzaibnd-model`, dropped after)
 * and an opaque section string no ontology names — store rows only, no record.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type {
	AgentAssistantTurn,
	AgentLlmProvider,
	AgentToolUse,
	AgentTranscriptEntry,
	JudgedTurnRequest,
} from '../../src/ai/agent/llm_provider.ts';
import { type AgentLoopEvent, runAgent } from '../../src/ai/agent/loop.ts';
import {
	AGENT_TOOL_RESULT_MAX_CHARS,
	AI_HARD_CEILINGS,
	agentToolCallsPerTurn,
	agentToolConcurrency,
	CLUSTER_NEIGHBOUR_TOP_K_MAX,
	mapBounded,
	similarSeedLimit,
	VECTOR_QUERY_ROW_CEILING,
} from '../../src/ai/bounds.ts';
import { type CandidateRecord, clusterRecords } from '../../src/ai/identify/cluster.ts';
import { buildLlmProvider } from '../../src/ai/rag/ask_config.ts';
import type { MultimodalEmbeddingProvider } from '../../src/ai/rag/multimodal_embedding_provider.ts';
import { ObjectRetrieval } from '../../src/ai/rag/object_retrieval.ts';
import * as retrieval from '../../src/ai/rag/retrieval.ts';
import type { EmbeddingRow } from '../../src/ai/rag/types.ts';
import * as vectorStore from '../../src/ai/rag/vector_store.ts';
import {
	denseSearch,
	getRecordVectors,
	lexicalQuery,
	lexicalSearch,
	queryDense,
	upsertEmbeddingRows,
} from '../../src/ai/rag/vector_store.ts';
import { config } from '../../src/config/config.ts';
import type { AccessFilter } from '../../src/core/identify/match.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { TEST_METER } from '../helpers/agent_meter.ts';
import { dropScratchModelPartition } from '../helpers/rag_scratch_partition.ts';

const USER: Principal = { userId: 7, isGlobalAdmin: false, isDeveloper: false };
const KEYS = ['DEDALO_AGENT_MAX_TOOL_CALLS_PER_TURN', 'DEDALO_AGENT_TOOL_CONCURRENCY'] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
	for (const key of KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

class OneToolTurn implements AgentLlmProvider {
	readonly name = 'scripted';
	readonly seen: AgentTranscriptEntry[][] = [];
	constructor(private readonly uses: AgentToolUse[]) {}
	async createTurn(request: JudgedTurnRequest): Promise<AgentAssistantTurn> {
		this.seen.push([...request.transcript]);
		return this.seen.length === 1
			? { text: '', tool_uses: this.uses, stop_reason: 'tool_use' }
			: { text: 'done', tool_uses: [], stop_reason: 'end_turn' };
	}
}

function calls(count: number, name = 'zz_unknown_tool'): AgentToolUse[] {
	return Array.from({ length: count }, (_, index) => ({ id: `t${index}`, name, input: {} }));
}

function fedBack(provider: OneToolTurn): { content: string; is_error: boolean }[] {
	const entry = provider.seen[1]?.find((item) => item.role === 'tool_results') as
		| { results: { content: string; is_error: boolean }[] }
		| undefined;
	return entry?.results ?? [];
}

describe('RCX-028 — one agent turn is bounded', () => {
	test('300 requested calls: the cap runs, the rest are refused unrun, all answered', async () => {
		const events: AgentLoopEvent[] = [];
		const provider = new OneToolTurn(calls(300));
		await runAgent(USER, 'q', provider, {
			meter: TEST_METER,
			onEvent: (event) => events.push(event),
		});
		const ran = events.filter((event) => event.type === 'tool_use').length;
		expect(ran).toBe(agentToolCallsPerTurn());
		const results = fedBack(provider);
		expect(results.length).toBe(300);
		const refused = results.filter((result) => result.content.includes('too many tool calls'));
		expect(refused.length).toBe(300 - agentToolCallsPerTurn());
	});

	test('never more than the concurrency bound in flight', async () => {
		process.env.DEDALO_AGENT_TOOL_CONCURRENCY = '3';
		const events: AgentLoopEvent[] = [];
		await runAgent(USER, 'q', new OneToolTurn(calls(16)), {
			meter: TEST_METER,
			onEvent: (event) => events.push(event),
		});
		let open = 0;
		let peak = 0;
		for (const event of events) {
			if (event.type === 'tool_use') peak = Math.max(peak, ++open);
			if (event.type === 'tool_result') open--;
		}
		expect(peak).toBe(3);
	});

	test('a result over the size bound is replaced by a refusal asking to narrow', async () => {
		const huge = `zz_${'x'.repeat(AGENT_TOOL_RESULT_MAX_CHARS)}`;
		const provider = new OneToolTurn(calls(1, huge));
		await runAgent(USER, 'q', provider, { meter: TEST_METER });
		const [result] = fedBack(provider);
		expect(result?.is_error).toBe(true);
		expect(result?.content).toContain('tool result too large');
		expect(result?.content.length).toBeLessThan(2_000);
	});

	test('configured values past the hard ceilings are clamped', () => {
		process.env.DEDALO_AGENT_MAX_TOOL_CALLS_PER_TURN = '1000000';
		process.env.DEDALO_AGENT_TOOL_CONCURRENCY = '1e9';
		expect(agentToolCallsPerTurn()).toBe(AI_HARD_CEILINGS.toolCallsPerTurn);
		expect(agentToolConcurrency()).toBe(AI_HARD_CEILINGS.toolConcurrency);
		process.env.DEDALO_AGENT_MAX_TOOL_CALLS_PER_TURN = '-5';
		expect(agentToolCallsPerTurn()).toBe(1);
	});
});

describe('RDA-1356 — a provider timeout past the timer limit waits, it does not fire at once', () => {
	// 30 days in seconds: over 2^31-1 ms, which makes setTimeout fire after 1 ms. The embedding
	// timeout goes through the same step; its key is refused at boot past the limit.
	const TOO_LONG = String(30 * 24 * 3600);
	let server: ReturnType<typeof Bun.serve>;
	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch: async () => {
				await Bun.sleep(150);
				return Response.json({ choices: [{ message: { content: 'slow answer' } }] });
			},
		});
	});
	afterAll(async () => {
		await server.stop(true);
	});

	test.each([TOO_LONG, '0', '-5'])(
		'the generation model, DEDALO_RAG_LLM_TIMEOUT=%s',
		async (timeout) => {
			const provider = buildLlmProvider({
				DEDALO_RAG_LLM_ENDPOINT: `http://127.0.0.1:${server.port}/chat`,
				DEDALO_RAG_LLM_TIMEOUT: timeout,
			});
			const result = await provider.generate({
				system: 's',
				prompt: 'q',
				context: '',
				passages: [],
			});
			expect(result.answer).toBe('slow answer');
		},
	);
});

describe('mapBounded', () => {
	test('10 000 items at width 4: order kept, never more than 4 in flight', async () => {
		let open = 0;
		let peak = 0;
		const out = await mapBounded(
			Array.from({ length: 10_000 }, (_, index) => index),
			4,
			async (item) => {
				peak = Math.max(peak, ++open);
				await Promise.resolve();
				open--;
				return item * 2;
			},
		);
		expect(peak).toBe(4);
		expect(out[9_999]).toBe(19_998);
		expect(out.every((value, index) => value === index * 2)).toBe(true);
	});
});

describe('RCX-029 — a cluster node asks for at most CLUSTER_NEIGHBOUR_TOP_K_MAX neighbours', () => {
	test('neighbour_top_k 1e9 reaches the image leg clamped', async () => {
		const asked: number[] = [];
		const rec = (sectionId: number): CandidateRecord => ({ sectionTipo: 'test3', sectionId });
		const allowAll: AccessFilter = async (_principal, records) => [...records];
		await clusterRecords({
			sectionTipos: ['test3'],
			principal: USER,
			records: [rec(1), rec(2), rec(3)],
			neighbourTopK: 1e9,
			ports: {
				hasImageIndex: async () => true,
				imageNeighbours: async ({ topK }) => {
					asked.push(topK);
					return [];
				},
				criteriaNeighbours: async () => [],
			},
			filterAccessible: allowAll,
			loadProfile: async () => null,
		});
		expect(asked.length).toBe(3);
		expect(Math.max(...asked)).toBe(CLUSTER_NEIGHBOUR_TOP_K_MAX);
	});
});

const MODEL = 'zzaibnd-model';
const SECTION = 'zzaibnd1';
const DIM = 8;
const WORD = 'zzaibndword';
const IMAGE_SEED = 1_300;

function row(
	sectionId: number,
	componentTipo: string,
	lang: string,
	chunkIndex: number,
): EmbeddingRow {
	const embedding = Array.from({ length: DIM }, (_, i) => (i === sectionId % DIM ? 1 : 0.1));
	return {
		sectionTipo: SECTION,
		sectionId,
		componentTipo,
		lang,
		chunkIndex,
		provider: 'zzaibnd',
		model: MODEL,
		dimension: DIM,
		embedding,
		sourceHash: `zzaibnd-${sectionId}-${componentTipo}-${lang}-${chunkIndex}`,
		sourceText: `${WORD} ${lang} ${chunkIndex}`,
		tokenCount: 2,
		parentKey: null,
		chunkMeta: null,
	};
}

/**
 * Drop the private partition — before (a crashed run's leftovers would skew the
 * counts) and after; the helper asks the schema that it is gone.
 */
async function dropScratchPartition(): Promise<void> {
	await dropScratchModelPartition(MODEL);
}

describe('the vector store is bounded (suite RAG store, private partition)', () => {
	const dataLang = config.lang.dataLangDefault;
	const otherLang = dataLang === 'lg-eng' ? 'lg-spa' : 'lg-eng';

	beforeAll(async () => {
		await assertTestDatabase('ai_bounds_native');
		await dropScratchPartition();
		const rows: EmbeddingRow[] = [];
		// The SEED (id 1): 3 texts x 2 langs x 50 chunks = 300 stored vectors.
		for (const component of ['zzaibt1', 'zzaibt2', 'zzaibt3']) {
			for (const lang of [otherLang, dataLang]) {
				for (let chunk = 0; chunk < 50; chunk++) rows.push(row(1, component, lang, chunk));
			}
		}
		// A partition over the row ceiling: 1 200 more rows across records 2..1201.
		for (let id = 2; id <= 1_201; id++) rows.push(row(id, 'zzaibt1', dataLang, 0));
		// An IMAGE seed (id 1300): 10 obverse vectors stored before 2 reverse ones.
		// Each vector names its chunk in its first dimension (chunk + 1), so a
		// scan's query vector says WHICH stored vector it was.
		for (let chunk = 0; chunk < 12; chunk++) {
			const base = row(IMAGE_SEED, 'zzaibt1', 'lg-nolan', chunk);
			rows.push({
				...base,
				embedding: base.embedding.map((value, i) => (i === 0 ? chunk + 1 : value)),
				modality: 'image',
				sourceText: `zzaibnd image ${chunk}`,
				chunkMeta: { view: chunk < 10 ? 'obverse' : 'reverse' },
			});
		}
		await upsertEmbeddingRows(rows);
	});

	afterAll(async () => {
		await dropScratchPartition();
	});

	test('RCX-033: a 300-chunk seed yields the bounded seeds — data lang, first chunks first', async () => {
		const seeds = await getRecordVectors({ sectionTipo: SECTION, sectionId: 1 }, MODEL, {
			limit: similarSeedLimit(),
		});
		expect(seeds.length).toBe(similarSeedLimit());
		// The two langs are distinguishable (source text names the lang): every
		// seed is the request's data lang — 150 of them exist, more than the bound.
		expect(seeds.every((seed) => seed.sourceText.includes(` ${dataLang} `))).toBe(true);
		const firsts = seeds.filter((seed) => seed.chunkIndex === 0).map((seed) => seed.componentTipo);
		expect(firsts.sort()).toEqual(['zzaibt1', 'zzaibt2', 'zzaibt3']);
		expect(Math.max(...seeds.map((seed) => seed.chunkIndex))).toBeLessThan(similarSeedLimit());
	});

	test('RCX-033: the view is filtered BEFORE the seed bound (a later-stored view is found)', async () => {
		const locator = { sectionTipo: SECTION, sectionId: IMAGE_SEED };
		const limit = similarSeedLimit();
		expect(limit).toBeLessThan(11); // the reverse vectors sit past the bound
		const all = await getRecordVectors(locator, MODEL, { modality: 'image', limit });
		expect(all.length).toBe(limit);
		expect(all.every((seed) => seed.view === 'obverse')).toBe(true);
		const reverse = await getRecordVectors(locator, MODEL, {
			modality: 'image',
			view: 'reverse',
			limit,
		});
		expect(reverse.map((seed) => seed.chunkIndex)).toEqual([10, 11]);
		expect(reverse.every((seed) => seed.view === 'reverse')).toBe(true);
	});

	test('RCX-033: findSimilarObjects scans the requested view, wherever it is stored', async () => {
		// The seed gate is the ACL's concern (gated elsewhere); here it passes the
		// vectors through so the door under test is the view selection.
		const gate = spyOn(retrieval, 'gateSeedVectors').mockImplementation(
			async (_principal, _locator, vectors) => vectors,
		);
		const scans = spyOn(vectorStore, 'queryDense').mockImplementation(async () => []);
		// Pinned: 8 seeds (> the 2 reverse vectors) — a view-blind scan would take
		// 8 OBVERSE vectors, whatever the installation's configured bound.
		const savedLimit = process.env.DEDALO_RAG_SIMILAR_MAX_SEEDS;
		process.env.DEDALO_RAG_SIMILAR_MAX_SEEDS = '8';
		try {
			expect(similarSeedLimit()).toBe(8);
			const multimodal = { model: () => MODEL } as unknown as MultimodalEmbeddingProvider;
			const hits = await new ObjectRetrieval(multimodal).findSimilarObjects(
				USER,
				{ sectionTipo: SECTION, sectionId: IMAGE_SEED },
				{ view: 'reverse', mode: 'visual' },
			);
			expect(hits).toEqual([]);
			// WHICH vectors were scanned: the two reverse ones (chunks 10, 11), no other.
			const scanned = scans.mock.calls.map(
				(call) => Math.round((call[1] as number[])[0] as number) - 1,
			);
			expect(scanned.sort((a, b) => a - b)).toEqual([10, 11]);
		} finally {
			if (savedLimit === undefined) delete process.env.DEDALO_RAG_SIMILAR_MAX_SEEDS;
			else process.env.DEDALO_RAG_SIMILAR_MAX_SEEDS = savedLimit;
			scans.mockRestore();
			gate.mockRestore();
		}
	});

	test('a configured seed limit past the ceiling is clamped', () => {
		const saved = process.env.DEDALO_RAG_SIMILAR_MAX_SEEDS;
		process.env.DEDALO_RAG_SIMILAR_MAX_SEEDS = '100000';
		try {
			expect(similarSeedLimit()).toBe(AI_HARD_CEILINGS.similarSeeds);
		} finally {
			if (saved === undefined) delete process.env.DEDALO_RAG_SIMILAR_MAX_SEEDS;
			else process.env.DEDALO_RAG_SIMILAR_MAX_SEEDS = saved;
		}
	});

	test('LIMIT 1e9 returns at most the row ceiling — dense and lexical, both APIs', async () => {
		const vector = Array.from({ length: DIM }, () => 0.5);
		const counts = [
			(await denseSearch(MODEL, vector, 1e9)).length,
			(await queryDense(MODEL, vector, 1e9)).length,
			(await lexicalSearch(WORD, 1e9, undefined, [SECTION])).length,
			(await lexicalQuery(WORD, 1e9, { sectionTipos: [SECTION] })).length,
		];
		for (const count of counts) expect(count).toBe(VECTOR_QUERY_ROW_CEILING);
	});
});
