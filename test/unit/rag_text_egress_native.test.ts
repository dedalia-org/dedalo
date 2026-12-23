/**
 * Gate (audit P1-1, plan Q5.4): RECORD TEXT reaches an off-premises embedder only
 * when the institution's egress statement allows it — decided BEFORE the embed call.
 *
 * Before: `indexRecordText` handed every group document to `provider.embed()` with
 * no egress question at all, so a never-egress section's text (and text deep-resolved
 * into a host record FROM one) was POSTed to whatever DEDALO_RAG_EMBEDDING_ENDPOINT
 * named; the never-egress list and the RAG opt-in were consulted by `ask` alone.
 *
 * Built situation, no DB, no network: a REAL SidecarEmbeddingProvider whose transport
 * is an injected fetch that records every request, a scripted store, the generic
 * `test` TLD. The wire is the observable: a withheld document is a request that never
 * happened.
 */

import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
	CLOSED_EGRESS_POLICY,
	defaultRagEgressEnv,
	type EgressPolicy,
	ragEgressPolicy,
} from '../../src/ai/egress_decision.ts';
import { defaultRagEnv, llmEgress } from '../../src/ai/rag/ask_config.ts';
import { RagConfig } from '../../src/ai/rag/config.ts';
import type { EmbedDoc } from '../../src/ai/rag/embed_source.ts';
import { SidecarEmbeddingProvider } from '../../src/ai/rag/embedding_provider.ts';
import {
	buildRagIndexer,
	RagIndexer,
	type RagIndexerDeps,
	type RagStore,
} from '../../src/ai/rag/indexer.ts';
import type { EmbeddingRow, RecordLocator } from '../../src/ai/rag/types.ts';
import { getCounters, resetCountersForTests } from '../../src/core/api/counter_store.ts';

const HOST = 'test2';
const CONTRIBUTOR = 'test3';
const LOCATOR: RecordLocator = { sectionTipo: HOST, sectionId: 1 };
const GROUP = 'default';
const TEXT = 'An informant remembers the valley before the reservoir flooded the fields.';

const OFF_PREMISES = 'https://embed.vendor.example';
const ON_PREMISES = 'http://127.0.0.1:9';
const ON_LAN = 'http://10.1.2.3:8085';

interface Wire {
	requests: { url: string; body: string }[];
}

/** A real sidecar provider whose transport records every request and answers 4-dim vectors. */
function sidecar(endpoint: string, wire: Wire): SidecarEmbeddingProvider {
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const body = String(init?.body ?? '');
		wire.requests.push({ url: String(input), body });
		const count = (JSON.parse(body) as { input: string[] }).input.length;
		return new Response(
			JSON.stringify({ embeddings: Array.from({ length: count }, () => [0.1, 0.2, 0.3, 0.4]) }),
			{ status: 200, headers: { 'Content-Type': 'application/json' } },
		);
	}) as typeof fetch;
	return new SidecarEmbeddingProvider({ endpoint, model: 'test-embed', fetchImpl });
}

function fakeStore(stored: Map<string, string> = new Map()) {
	const calls = { upserts: [] as EmbeddingRow[][], stale: [] as string[] };
	const store: RagStore = {
		diffHashes: async () => new Map(stored),
		upsertEmbeddingRows: async (rows) => {
			calls.upserts.push(rows);
		},
		deleteStale: async (_locator, componentTipo, lang, _model, validCount) => {
			calls.stale.push(`${componentTipo}|${lang}|${validCount}`);
			return 0;
		},
		deleteRecordModality: async () => {},
		deleteRecord: async () => {},
		listSectionIds: async () => [],
		listIndexedTextIds: async () => [],
		setRecordEmpty: async () => {},
	};
	return { store, calls };
}

function indexer(
	provider: SidecarEmbeddingProvider,
	store: RagStore,
	policy: EgressPolicy | undefined,
	contributors: EmbedDoc['contributors'],
): RagIndexer {
	const ontology = {
		getProperties: async () => null,
		getModelByTipo: async (tipo: string) => (tipo === HOST ? 'section' : 'component_input_text'),
		getTranslatable: async () => false,
		getSectionMapRag: async (tipo: string) =>
			tipo === HOST
				? {
						embed: [
							{ id: GROUP, ddo_map: [{ tipo: 'test99', section_tipo: 'self', mode: 'list' }] },
						],
					}
				: null,
	};
	return new RagIndexer({
		config: new RagConfig(ontology as never),
		provider,
		ontology: ontology as never,
		store,
		langs: [],
		nolan: 'lg-nolan',
		resolveDocs: async () => [{ group: GROUP, lang: 'lg-nolan', text: TEXT, contributors }],
		recordTitle: async () => 'Test Record',
		...(policy === undefined ? {} : { egressPolicy: policy }),
	});
}

const HOST_ONLY: EmbedDoc['contributors'] = [
	{ componentTipo: 'test99', sectionTipos: [HOST], gated: [], targetRecords: [] },
];
/** Deep-resolved text FROM another section (a linked term's label). */
const WITH_CONTRIBUTOR: EmbedDoc['contributors'] = [
	{ componentTipo: 'test99', sectionTipos: [HOST], gated: [], targetRecords: [] },
	{ componentTipo: 'test98', sectionTipos: [CONTRIBUTOR], gated: [], targetRecords: [] },
];
/** Text from a DECLARED nested ddo of another section (RCY-087 `gated`). */
const WITH_GATED: EmbedDoc['contributors'] = [
	{
		componentTipo: 'test99',
		sectionTipos: [HOST],
		gated: [{ sectionTipo: CONTRIBUTOR, componentTipo: 'test97' }],
		targetRecords: [],
	},
];

const OPTED_IN: EgressPolicy = { forbiddenSections: new Set(), allowExternalDefault: true };
const policyForbidding = (section: string): EgressPolicy => ({
	forbiddenSections: new Set([section]),
	allowExternalDefault: true,
});

beforeEach(() => resetCountersForTests());

describe('P1-1: an off-premises embedder never receives withheld record text', () => {
	test('the closed default (no opt-in): nothing is sent, nothing written, not retried', async () => {
		const wire: Wire = { requests: [] };
		const { store, calls } = fakeStore();
		const ok = await indexer(
			sidecar(OFF_PREMISES, wire),
			store,
			undefined,
			HOST_ONLY,
		).indexRecordText(LOCATOR);
		expect(wire.requests).toEqual([]);
		expect(calls.upserts).toEqual([]);
		// A policy outcome, not a failure: the queue does not retry it forever.
		expect(ok).toBe(true);
		expect(getCounters().rag_index_egress_withheld).toBe(1);
	});

	test('opted in, but the HOST section is on the never-egress list', async () => {
		const wire: Wire = { requests: [] };
		const { store } = fakeStore();
		await indexer(
			sidecar(OFF_PREMISES, wire),
			store,
			policyForbidding(HOST),
			HOST_ONLY,
		).indexRecordText(LOCATOR);
		expect(wire.requests).toEqual([]);
	});

	test('opted in, but text deep-resolved FROM a forbidden section rides in the document', async () => {
		const wire: Wire = { requests: [] };
		const { store } = fakeStore();
		await indexer(
			sidecar(OFF_PREMISES, wire),
			store,
			policyForbidding(CONTRIBUTOR),
			WITH_CONTRIBUTOR,
		).indexRecordText(LOCATOR);
		expect(wire.requests).toEqual([]);
	});

	test('opted in, but a declared nested ddo of a forbidden section rides in the document', async () => {
		const wire: Wire = { requests: [] };
		const { store } = fakeStore();
		await indexer(
			sidecar(OFF_PREMISES, wire),
			store,
			policyForbidding(CONTRIBUTOR),
			WITH_GATED,
		).indexRecordText(LOCATOR);
		expect(wire.requests).toEqual([]);
	});

	test('opted in, but a label a select printed as its own text comes from a forbidden section', async () => {
		const wire: Wire = { requests: [] };
		const { store } = fakeStore();
		await indexer(sidecar(OFF_PREMISES, wire), store, policyForbidding(CONTRIBUTOR), [
			{
				componentTipo: 'test99',
				sectionTipos: [HOST],
				gated: [],
				targetRecords: [],
				resolvedFrom: [CONTRIBUTOR],
			},
		]).indexRecordText(LOCATOR);
		expect(wire.requests).toHaveLength(0);
	});

	test('a withheld CHANGED document: its stale stored group is pruned, nothing is sent', async () => {
		const wire: Wire = { requests: [] };
		const { store, calls } = fakeStore(new Map([[`rag:${GROUP}|lg-nolan|0`, 'old-hash']]));
		const ok = await indexer(
			sidecar(OFF_PREMISES, wire),
			store,
			CLOSED_EGRESS_POLICY,
			HOST_ONLY,
		).indexRecordText(LOCATOR);
		expect(ok).toBe(true);
		expect(wire.requests).toEqual([]);
		// The index never keeps text the record no longer has (deleting leaks nothing).
		expect(calls.stale).toEqual([`rag:${GROUP}|lg-nolan|0`]);
	});

	test('a withheld UNCHANGED document: the stored group survives (a policy toggle prunes nothing)', async () => {
		// Index once on premises to learn the stored hashes, then withhold.
		const first = fakeStore();
		await indexer(
			sidecar(ON_PREMISES, { requests: [] }),
			first.store,
			undefined,
			HOST_ONLY,
		).indexRecordText(LOCATOR);
		const rows = first.calls.upserts.flat();
		expect(rows.length).toBeGreaterThan(0);
		const stored = new Map(
			rows.map((row) => [`${row.componentTipo}|${row.lang}|${row.chunkIndex}`, row.sourceHash]),
		);
		const wire: Wire = { requests: [] };
		const { store, calls } = fakeStore(stored);
		await indexer(
			sidecar(OFF_PREMISES, wire),
			store,
			CLOSED_EGRESS_POLICY,
			HOST_ONLY,
		).indexRecordText(LOCATOR);
		expect(wire.requests).toEqual([]);
		expect(calls.stale).toEqual([`rag:${GROUP}|lg-nolan|${rows.length}`]);
		expect(getCounters().rag_index_egress_withheld ?? 0).toBe(0); // nothing needed deciding
	});
});

describe('P1-1 negative controls: what MAY leave, does', () => {
	test('opted in, nothing forbidden: the off-premises embedder receives the text', async () => {
		const wire: Wire = { requests: [] };
		const { store, calls } = fakeStore();
		const ok = await indexer(
			sidecar(OFF_PREMISES, wire),
			store,
			OPTED_IN,
			WITH_CONTRIBUTOR,
		).indexRecordText(LOCATOR);
		expect(ok).toBe(true);
		expect(wire.requests.length).toBe(1);
		expect(wire.requests[0]?.body).toContain('reservoir');
		expect(calls.upserts.length).toBe(1);
	});

	test('a loopback embedder is on premises: it indexes everything under the closed policy', async () => {
		const wire: Wire = { requests: [] };
		const { store, calls } = fakeStore();
		await indexer(
			sidecar(ON_PREMISES, wire),
			store,
			policyForbidding(HOST),
			HOST_ONLY,
		).indexRecordText(LOCATOR);
		expect(wire.requests.length).toBe(1);
		expect(calls.upserts.length).toBe(1);
	});

	test('a private-network address literal is on premises too', async () => {
		const wire: Wire = { requests: [] };
		const { store } = fakeStore();
		await indexer(sidecar(ON_LAN, wire), store, CLOSED_EGRESS_POLICY, HOST_ONLY).indexRecordText(
			LOCATOR,
		);
		expect(wire.requests.length).toBe(1);
	});
});

describe('the production statement is read from the catalog keys', () => {
	const KEYS = [
		'DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS',
		'DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT',
	] as const;
	test('a JSON-array never-egress list and the opt-in round-trip into the policy', () => {
		const saved = KEYS.map((key) => process.env[key]);
		try {
			process.env.DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS = '["test2","test3"]';
			process.env.DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT = 'true';
			const policy = ragEgressPolicy(defaultRagEgressEnv());
			expect([...policy.forbiddenSections].sort()).toEqual(['test2', 'test3']);
			expect(policy.allowExternalDefault).toBe(true);
			// An explicit non-true value (independent of the machine's ../private/.env).
			process.env.DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT = 'false';
			expect(ragEgressPolicy(defaultRagEgressEnv()).allowExternalDefault).toBe(false);
			// The unset grammar, on the pure reader.
			expect(ragEgressPolicy({}).allowExternalDefault).toBe(false);
		} finally {
			KEYS.forEach((key, index) => {
				const value = saved[index];
				// assigning undefined coerces to the STRING 'undefined' — only delete truly unsets the key
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			});
		}
	});
});

describe('production wiring: the ask LLM declaration reaches the egress judge', () => {
	test('DEDALO_RAG_LLM_EGRESS=external makes a loopback gateway off premises through defaultRagEnv', () => {
		const keys = ['DEDALO_RAG_LLM_ENDPOINT', 'DEDALO_RAG_LLM_EGRESS'] as const;
		const saved = keys.map((key) => process.env[key]);
		try {
			process.env.DEDALO_RAG_LLM_ENDPOINT = 'http://127.0.0.1:9/v1/chat/completions';
			process.env.DEDALO_RAG_LLM_EGRESS = 'external';
			expect(llmEgress(defaultRagEnv()).offPremises).toBe(true);
			process.env.DEDALO_RAG_LLM_EGRESS = 'address';
			expect(llmEgress(defaultRagEnv()).offPremises).toBe(false);
		} finally {
			keys.forEach((key, index) => {
				const value = saved[index];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			});
		}
	});
});

describe('production wiring: buildRagIndexer carries the configured statement', () => {
	const KEYS = [
		'DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS',
		'DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT',
		'DEDALO_RAG_EMBEDDING_PROVIDER',
		'DEDALO_RAG_EMBEDDING_ENDPOINT',
		'DEDALO_RAG_EMBEDDING_EGRESS',
		'DEDALO_RAG_MEDIA_ENABLED',
		'DEDALO_RAG_MULTIMODAL_ENDPOINT',
		'DEDALO_RAG_IMAGE_EGRESS_POLICY',
	] as const;
	type Built = { deps: RagIndexerDeps };

	function withEnv(values: Partial<Record<(typeof KEYS)[number], string>>, run: () => void): void {
		const saved = KEYS.map((key) => process.env[key]);
		try {
			for (const key of KEYS) process.env[key] = values[key] ?? '';
			// a closed-choice key takes no '' (ConfigValueRefusal): its default is spelled
			process.env.DEDALO_RAG_EMBEDDING_EGRESS = values.DEDALO_RAG_EMBEDDING_EGRESS ?? 'address';
			run();
		} finally {
			KEYS.forEach((key, index) => {
				const value = saved[index];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			});
		}
	}

	test('the text and image policies, and the embedder address, are the configured ones', () => {
		withEnv(
			{
				DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS: '["test2"]',
				DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT: 'true',
				DEDALO_RAG_EMBEDDING_PROVIDER: 'sidecar',
				DEDALO_RAG_EMBEDDING_ENDPOINT: ON_PREMISES,
				DEDALO_RAG_MEDIA_ENABLED: 'true',
				DEDALO_RAG_MULTIMODAL_ENDPOINT: ON_PREMISES,
				DEDALO_RAG_IMAGE_EGRESS_POLICY: 'allow_external',
			},
			() => {
				const { deps } = buildRagIndexer() as unknown as Built;
				expect(deps.egressPolicy?.allowExternalDefault).toBe(true);
				expect([...(deps.egressPolicy?.forbiddenSections ?? [])]).toEqual(['test2']);
				expect(deps.provider.egress.offPremises).toBe(false);
				expect(deps.image?.egressPolicy.allowExternalDefault).toBe(true);
				expect([...(deps.image?.egressPolicy.forbiddenSections ?? [])]).toEqual(['test2']);
			},
		);
	});

	test('a declared-external gateway is off premises, and a standing withhold is said once, at build', () => {
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			withEnv(
				{
					DEDALO_RAG_EMBEDDING_PROVIDER: 'sidecar',
					DEDALO_RAG_EMBEDDING_ENDPOINT: ON_PREMISES,
					DEDALO_RAG_EMBEDDING_EGRESS: 'external',
				},
				() => {
					const { deps } = buildRagIndexer() as unknown as Built;
					expect(deps.provider.egress.offPremises).toBe(true);
					expect(deps.egressPolicy?.allowExternalDefault).toBe(false);
				},
			);
			const lines = warn.mock.calls.map((call) => String(call[0]));
			expect(
				lines.filter((line) => line.includes('WITHHELD from the embedding service')),
			).toHaveLength(1);
		} finally {
			warn.mockRestore();
		}
	});
});
