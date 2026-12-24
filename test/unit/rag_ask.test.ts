// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rule). That
// migration WAS a rename of opaque identifiers; since the 2026-08-30 port to
// `RagIndexer` (audit 2026-08-26, P1-14) it is not, because the gate now
// MATERIALISES a matrix row (`createScratchRecord` + `saveComponentData`) and
// resolves it back through the production `resolveEmbedDocs` seam. What the two
// tipos below must satisfy — MEASURED by mutating this file on 2026-08-30, not
// reasoned from the names:
//   • `SECTION_TIPO` must be a real `model: section`. Point it at the
//     section_group `test45`, or at a tipo that does not exist, and the fixture
//     save refuses: `fixture save failed for <tipo>/<id>`.
//   • `TEXT_COMPONENT` must be a component tipo the write path accepts for that
//     section; an unknown one refuses identically. Its MODEL is NOT pinned
//     here — `test17` (component_text_area) and `test22` (component_number)
//     both go green — because the embed group's `ddo_map` is declared by THIS
//     FILE's injected ontology port, not read from `test2`'s own
//     request_config (which happens to list `test52` as well).
// So neither rename is silent, but neither is free. And emptiness is caught on
// its own: aim the descriptor at a tipo nothing resolves for and the retrieval
// assertions go red on an empty store rather than passing on nothing.
//
// One ontological oddity, since the names suggest otherwise: `test52` is NOT a
// child of `test2`. Its ONLY defining node in
// `src/core/test_data/test_tld_ontology.json` is
// `{tipo: test52, parent: test45, model: component_input_text}`, and `test45`
// is the `components a-z` section_group of the OTHER test section, `test3`
// (every other `test52` occurrence in that file is a REFERENCE, not a second
// definition — mostly ddo_map and `relations`, plus a few property spellings:
// test118's section_list_thesaurus_indexation, test137's section_map term, and
// test212's component_info widget source). The pairing holds because the descriptor names the component
// explicitly with `section_tipo: 'self'` — it is a reuse, not a parentage.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { RAG_QUERY_MAX_BYTES } from '../../src/ai/bounds.ts';
import { ragApiActions } from '../../src/ai/rag/api.ts';
import { type AskDeps, fitTokenBudget, RESTRICTED_MSG, runAsk } from '../../src/ai/rag/ask.ts';
import { askRuntimeConfigFromEnv, defaultRagEnv } from '../../src/ai/rag/ask_config.ts';
import { defaultOntologyPort, type OntologyPort, RagConfig } from '../../src/ai/rag/config.ts';
import { resolveEmbedDocs } from '../../src/ai/rag/embed_source.ts';
import {
	DeterministicHashProvider,
	getEmbeddingProvider,
} from '../../src/ai/rag/embedding_provider.ts';
import { defaultRagStore, RagIndexer } from '../../src/ai/rag/indexer.ts';
import {
	generationTokenCeiling,
	HttpLlmProvider,
	type LlmPassage,
	StubLlmProvider,
} from '../../src/ai/rag/llm_provider.ts';
import { PassThroughReranker } from '../../src/ai/rag/reranker.ts';
import type { RagPassageHit } from '../../src/ai/rag/retrieval.ts';
import { deleteRecordChunks, upsertEmbeddingRows } from '../../src/ai/rag/vector_store.ts';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { readAiSpend } from '../../src/core/security/ai_spend.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	type AiSpendLimitSnapshot,
	restoreAiSpendLimits,
	setAiSpendLimits,
	sweepAiSpendLedger,
} from '../helpers/ai_spend_ledger.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

/**
 * ask grounded-Q&A pipeline (Brick 5). Runs offline (deterministic embedder +
 * stub LLM) against the live DBs. Asserts the load-bearing invariants: grounded
 * answer + citations; the grounding gate refuses with NO model call; token-budget
 * keeps ≥1 passage; an LLM transport failure maps to generation_failed.
 *
 * THE GROUNDING FIXTURE IS BUILT THROUGH THE PRODUCTION PATH (2026-08-30, audit
 * 2026-08-26 P1-14). Until now the record was indexed by `indexComponentText` —
 * a door in `retrieval.ts` with NO production caller and its own unchecked
 * `embed()` cast. It is deleted; the record below is written through the real
 * save path and indexed by `RagIndexer`, the class `buildRagIndexer()` wires for
 * the drain and the save queue, over the REAL `resolveEmbedDocs` seam. So the
 * passages the ask pipeline grounds on — including their `contributors`, which
 * the egress gate reads — are the ones a curator's save would have produced.
 */

process.env.DEDALO_RAG_ENABLED = 'true';

/**
 * PIN THE EMBEDDING PROVIDER — the file claimed offline and read the machine.
 *
 * `getEmbeddingProvider()` resolves from config, and this developer's
 * `../private/.env` sets `DEDALO_RAG_EMBEDDING_PROVIDER=sidecar`. With no
 * sidecar listening, `SidecarEmbeddingProvider.embed()` returns `[]` — its
 * documented fail-closed answer — and this gate wrote NULL embeddings until
 * Postgres refused with an opaque not-null violation on
 * `rag_embeddings_bge_m3`. Any value but `sidecar` selects the deterministic
 * hash provider, which is offline and reproducible.
 *
 * Both halves need the pin: the index half takes the provider by INJECTION
 * (below); the search half has no seam — `hybridCandidates` (retrieval.ts)
 * calls `getEmbeddingProvider()` itself — so it takes the key. They must agree,
 * because `provider.model` is the store's PARTITION KEY: indexing under
 * `det-hash-v1` and querying under `bge-m3` is not a wrong answer, it is
 * silently zero rows — which here reads as "not grounded", the exact assertion
 * this file makes about DENIED users.
 *
 * The prior value is RESTORED, not deleted: `bun test` runs a tier's files in
 * one process, and deleting the key would hand the next file the machine's
 * sidecar config instead of what it had.
 */
const PRIOR_EMBEDDING_PROVIDER = process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
process.env.DEDALO_RAG_EMBEDDING_PROVIDER = 'deterministic';

const SECTION_TIPO = 'test2';
/**
 * The component this gate embeds: `component_input_text`, defined under
 * `test45` — see the header for why that is NOT a child of `test2` and why the
 * pairing works anyway. A literal leaf, so `emitDdoData` hands it a plain
 * string `entries[].value`, which is what `resolveEmbedDocs` harvests.
 */
const TEXT_COMPONENT = 'test52';
const DOC_LANG = 'lg-eng';
/** The embed group this gate declares; chunks store under `rag:<id>`. */
const EMBED_GROUP = 'probe';
const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
/**
 * The `ask` door is METERED (ai_spend.ts) and an unset limit is 0, so root gets
 * explicit user-level AI limits for this gate's door legs (ample — the limits
 * are ai_spend_budget_native's subject), restored after with its ledger swept.
 */
let rootLimits: AiSpendLimitSnapshot | null = null;
const NO_ACCESS: Principal = { userId: 999999, isGlobalAdmin: false, isDeveloper: false };

// Reserved-high scratch twin (test/helpers/test_data.ts conventions): a fixed id
// clear of genuine records and of the sibling gates' bands, so the run is
// reproducible and the shared matrix counter never moves.
const COIN_ID = 906421;
const createdIds: number[] = [COIN_ID];

const COIN_TEXT =
	'Moneda ibérica de bronce acuñada en la ceca de Abariltur, con jinete y leyenda ibérica.';

type Ctx = { requestId: string; session: { userId: number } | null; principal?: Principal };
const askRqo = (options: Record<string, unknown>) => ({ options }) as never;

const passage = (over: Partial<RagPassageHit> = {}): RagPassageHit => ({
	section_tipo: 'test2',
	section_id: 1,
	component_tipo: 'testmint1002',
	lang: 'lg-spa',
	chunk_index: 0,
	snippet: 'x'.repeat(40),
	score: 1,
	...over,
});

/** Every ceiling runAsk reserved before a generation (RCY-086 / RCY-088). */
const reservedCeilings: number[] = [];

const baseDeps = (llm: AskDeps['llm']): AskDeps => ({
	llm,
	reranker: new PassThroughReranker(),
	egress: async () => 'restricted' as const,
	contributorEgress: async () => 'public' as const,
	systemPrompt: async () => 'system prompt',
	reserveGeneration: async (ceiling) => {
		reservedCeilings.push(ceiling);
	},
});

/**
 * The real ontology port with ONE override: the `rag.embed` descriptor that opts
 * `test2` in. Everything else delegates to the live resolver so
 * `resolveEmbedDocs` resolves the ddo_map through the SAME request_config
 * machinery the human read uses. Injected into THIS FILE'S INDEXER ONLY — never
 * written into `dd_ontology`, which a test must not mutate.
 */
function probeOntology(): OntologyPort {
	const real = defaultOntologyPort();
	return {
		getProperties: (tipo) => real.getProperties(tipo),
		getModelByTipo: (tipo) => real.getModelByTipo(tipo),
		getTranslatable: (tipo) => real.getTranslatable(tipo),
		getSectionMapRag: async (tipo) =>
			tipo === SECTION_TIPO
				? {
						embed: [
							{
								id: EMBED_GROUP,
								ddo_map: [{ tipo: TEXT_COMPONENT, section_tipo: 'self', mode: 'list' }],
							},
						],
					}
				: null,
	};
}

/**
 * The PRODUCTION `RagIndexer` class, wired by hand. What it SHARES with
 * `buildRagIndexer()` (indexer.ts) is the load-bearing half: the real
 * `defaultRagStore()` and the real `resolveEmbedDocs` seam, so descriptor →
 * ddo_map → chunk → embed → upsert → stale-prune runs here exactly as it does
 * for the drain and the save queue.
 *
 * SIX constructor deps differ in value from `buildRagIndexer()` — `config`,
 * `ontology`, `provider`, `langs`, `nolan`, `recordTitle` — and the gate also
 * omits production's `...buildImageDeps()` entirely, since nothing here indexes
 * an image. The list below is what matters; treat it as the enumeration, not the
 * arithmetic. (An earlier revision said FIVE and folded `config` into `ontology`
 * in the same breath, which is exactly how an unlisted difference becomes an
 * untested one.)
 *  • `ontology` (and the `config` built over it) — the descriptor-bearing port
 *    above, so `test2` is opted in without mutating `dd_ontology`.
 *  • `provider` — an INJECTED `DeterministicHashProvider` rather than
 *    `getEmbeddingProvider()`: this half has a seam, so the pin is a dep and
 *    not an env read (the search half has none — see the provider-pin note).
 *  • `langs` — `[DOC_LANG]` rather than `config.menu.projectsDefaultLangs`:
 *    the fixture writes exactly one language, and inheriting the machine's
 *    list is the ambient-situation reading this suite forbids.
 *  • `nolan` — the literal `lg-nolan` rather than `readString('DEDALO_DATA_NOLAN')`,
 *    for that same reason.
 *  • `recordTitle` — deliberately EMPTY rather than `getTermByTipo`: the chunker
 *    prepends it to every chunk's embed text, and a section title shared by
 *    every chunk is pure noise in the one vector this gate grounds on.
 *
 * And one production dep is OMITTED: `buildRagIndexer()` spreads
 * `...(buildImageDeps() ?? {})`. This gate indexes text only, so it carries no
 * image half at all — the same shape an install with media indexing off gets.
 */
function offlineIndexer(): RagIndexer {
	const ontology = probeOntology();
	return new RagIndexer({
		ontology,
		config: new RagConfig(ontology),
		store: defaultRagStore(),
		provider: new DeterministicHashProvider(),
		langs: [DOC_LANG],
		nolan: 'lg-nolan',
		resolveDocs: resolveEmbedDocs,
		recordTitle: async () => '',
	});
}

beforeAll(async () => {
	// Clean BEFORE as well as after: a crashed earlier run leaves both a matrix
	// twin and its vectors behind, and an un-swept twin would be re-indexed with
	// stale text under a fixed id — the one way a reserved-high fixture can stop
	// being reproducible.
	await deleteRecordChunks(SECTION_TIPO, COIN_ID);
	await cleanScratchRecord(SECTION_TIPO, COIN_ID);
	await createScratchRecord(SECTION_TIPO, COIN_ID);
	const saved = await saveComponentData({
		componentTipo: TEXT_COMPONENT,
		sectionTipo: SECTION_TIPO,
		sectionId: COIN_ID,
		lang: DOC_LANG,
		changedData: [{ action: 'update', id: null, value: { lang: DOC_LANG, value: COIN_TEXT } }],
		userId: -1,
	});
	if (!saved.ok) throw new Error(`fixture save failed for ${SECTION_TIPO}/${COIN_ID}`);
	const indexed = await offlineIndexer().indexRecord({
		sectionTipo: SECTION_TIPO,
		sectionId: COIN_ID,
	});
	// indexRecord returns false on a RETRYABLE failure and never throws, so an
	// unchecked call would leave every grounding assertion below testing an empty
	// store — which reads as "not grounded", i.e. a FALSE GREEN on the refusal
	// tests and an unexplained red on the rest. Fail here instead.
	if (!indexed) throw new Error(`fixture index failed for ${SECTION_TIPO}/${COIN_ID}`);
	rootLimits = await setAiSpendLimits(
		{ userId: SUPERUSER.userId },
		{ runs: 1000, tokens: 100_000_000, embeds: 1000, vision: 1000 },
	);
});

afterAll(async () => {
	if (rootLimits !== null) await restoreAiSpendLimits([rootLimits]);
	await sweepAiSpendLedger([SUPERUSER.userId]);
	for (const id of createdIds) {
		await deleteRecordChunks(SECTION_TIPO, id);
		await cleanScratchRecord(SECTION_TIPO, id);
	}
	// assigning undefined coerces to the STRING 'undefined' — only delete truly unsets the key
	delete process.env.DEDALO_RAG_ENABLED;
	if (PRIOR_EMBEDDING_PROVIDER === undefined) {
		delete process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
	} else {
		process.env.DEDALO_RAG_EMBEDDING_PROVIDER = PRIOR_EMBEDDING_PROVIDER;
	}
});

describe('fitTokenBudget', () => {
	// The pin is an invariant of this file, not a hope: if the machine's config
	// ever wins again, every grounding assertion is embedding against a sidecar.
	test('the provider is PINNED deterministic, whatever this machine configures', () => {
		expect(getEmbeddingProvider().model).toBe('det-hash-v1');
	});

	test('keeps at least the top passage even when it exceeds the budget', () => {
		const kept = fitTokenBudget([passage(), passage({ chunk_index: 1 })], 'sys', 'q', 0);
		expect(kept.length).toBe(1);
	});
	test('empty passages → empty', () => {
		expect(fitTokenBudget([], 'sys', 'q', 100)).toEqual([]);
	});
});

describe('runAsk grounding gate', () => {
	test('a denied principal refuses WITHOUT calling the LLM', async () => {
		const stub = new StubLlmProvider();
		const result = await runAsk(
			{ principal: NO_ACCESS, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
			baseDeps(stub),
		);
		expect(result.grounded).toBe(false);
		expect(result.answer).toBe('');
		expect(stub.calls.length).toBe(0); // NO model call on refusal
	});

	test('an LLM transport failure propagates (caller maps to generation_failed)', async () => {
		const throwing: AskDeps['llm'] = {
			model: () => 'boom',
			generate: async () => {
				throw new Error('boom');
			},
		};
		await expect(
			runAsk(
				{ principal: SUPERUSER, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
				baseDeps(throwing),
			),
		).rejects.toThrow();
	});
});

describe('runAsk egress gate', () => {
	test('a restricted passage BLOCKS an external provider (no generate call, restricted refusal)', async () => {
		const external = new StubLlmProvider(); // stands in for the off-box provider
		const result = await runAsk(
			{ principal: SUPERUSER, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
			{ ...baseDeps(external), llmIsExternal: true }, // egress:'restricted' from baseDeps
		);
		expect(external.calls.length).toBe(0); // restricted content never egressed
		expect(result.grounded).toBe(false);
		expect(result.restricted).toBe(true);
		expect(result.answer).toBe('');
		expect(result.provenance.length).toBeGreaterThan(0); // sources still surfaced
	});

	test('a group passage with a restricted or unnamed contributor blocks an external provider (SEC7-123, RDA-1557)', async () => {
		const ask = async (contributors: string[]) => {
			const external = new StubLlmProvider();
			const result = await runAsk(
				{ principal: SUPERUSER, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
				{
					...baseDeps(external),
					llmIsExternal: true,
					egress: async () => 'public' as const,
					contributorEgress: async (tipo) => (tipo === 'test65' ? 'restricted' : 'public'),
					// the last stage before the provider: it hands on what it is given
					reranker: {
						rerank: async () => [passage({ component_tipo: 'rag:card', contributors })],
					} as unknown as AskDeps['reranker'],
				},
			);
			return { sent: external.calls.length, restricted: result.restricted === true };
		};
		expect(await ask([])).toEqual({ sent: 0, restricted: true });
		expect(await ask([SECTION_TIPO, 'test65'])).toEqual({ sent: 0, restricted: true });
		expect(await ask([SECTION_TIPO, 'test3'])).toEqual({ sent: 1, restricted: false });
		expect(await ask([SECTION_TIPO])).toEqual({ sent: 1, restricted: false }); // the control
	});

	test('a restricted passage falls back to the injected local provider', async () => {
		const external = new StubLlmProvider({ model: 'external' });
		const local = new StubLlmProvider({ model: 'local' });
		const result = await runAsk(
			{ principal: SUPERUSER, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
			{ ...baseDeps(external), llmIsExternal: true, localLlm: local },
		);
		expect(external.calls.length).toBe(0); // external still not called
		expect(local.calls.length).toBe(1); // local served it instead
		expect(result.grounded).toBe(true);
		expect(result.restricted).toBeUndefined();
	});

	test('a local (non-external) provider generates even when restricted', async () => {
		const local = new StubLlmProvider();
		const result = await runAsk(
			{ principal: SUPERUSER, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
			baseDeps(local), // llmIsExternal defaults false; egress:'restricted'
		);
		expect(local.calls.length).toBe(1);
		expect(result.grounded).toBe(true);
	});
});

describe('dd_rag_api ask', () => {
	test('superuser gets a grounded answer with citations', async () => {
		const res = await ragApiActions.ask(
			askRqo({ query: 'moneda de bronce con jinete', limit: 5 }),
			{
				principal: SUPERUSER,
			} as Ctx,
		);
		expect(res.body.msg).toBe('ok');
		// envelope v2: the payload is `data` (the `result` compat key was removed 2026-08-16)
		const result = res.body.data as {
			grounded: boolean;
			answer: string;
			citations: unknown[];
		};
		expect(result.grounded).toBe(true);
		expect(result.answer.length).toBeGreaterThan(0);
		expect(result.citations.length).toBeGreaterThan(0);
	});

	// The ACL half (a caller who reads nothing gets the NORMAL no_grounded_context
	// envelope) is runAsk's, pinned above with the same NO_ACCESS principal. At the
	// DOOR that caller holds no `tool_rag` grant (TOOLS-4, WC-2026-10-01-ai-spend-budget):
	// it is refused before anything is read or spent — ai_spend_budget_native drives
	// the granted / ungranted pair with real fixture profiles.
	test('a caller without the tool_rag grant is refused tool.not_authorized at the door', async () => {
		await expect(
			ragApiActions.ask(askRqo({ query: 'moneda de bronce con jinete', limit: 5 }), {
				principal: NO_ACCESS,
			} as Ctx),
		).rejects.toMatchObject({ code: 'tool.not_authorized' });
	});

	test('a dead LLM endpoint maps to generation_failed', async () => {
		process.env.DEDALO_RAG_LLM_ENDPOINT = 'http://127.0.0.1:1/nope'; // connection refused
		// Permit external egress so the (dead) endpoint is actually reached — the
		// egress gate otherwise blocks the external provider before any transport.
		process.env.DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT = 'true';
		try {
			// a transport failure is the typed rag.generation_failed THROW (never a fabricated answer)
			await expect(
				ragApiActions.ask(askRqo({ query: 'moneda de bronce', limit: 5 }), {
					principal: SUPERUSER,
				} as Ctx),
			).rejects.toMatchObject({ code: 'rag.generation_failed' });
		} finally {
			// assigning undefined coerces to the STRING 'undefined' — only delete truly unsets the key
			delete process.env.DEDALO_RAG_LLM_ENDPOINT;
			// assigning undefined coerces to the STRING 'undefined' — only delete truly unsets the key
			delete process.env.DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT;
		}
	});

	// P2-7 (plan Q5.4): localness is the endpoint ADDRESS. `Boolean(endpoint)` called
	// the cookbook's own R5 recipe (`http://127.0.0.1:8080/…`) external, so with the
	// default policy every passage was 'restricted' and ask refused without calling
	// the model the institution runs itself. A loopback model IS the local provider:
	// it is reached (here a dead port, so the reach shows as generation_failed —
	// never the restricted refusal), with external egress NOT opted in.
	test('a loopback LLM endpoint is the local provider: reached under the closed policy', async () => {
		process.env.DEDALO_RAG_LLM_ENDPOINT = 'http://127.0.0.1:1/v1/chat/completions';
		try {
			await expect(
				ragApiActions.ask(askRqo({ query: 'moneda de bronce', limit: 5 }), {
					principal: SUPERUSER,
				} as Ctx),
			).rejects.toMatchObject({ code: 'rag.generation_failed' });
		} finally {
			// assigning undefined coerces to the STRING 'undefined' — only delete truly unsets the key
			delete process.env.DEDALO_RAG_LLM_ENDPOINT;
		}
	});

	test('an external endpoint is NOT reached for restricted content (egress gate)', async () => {
		// Endpoint configured OFF PREMISES (a TEST-NET-3 address: not this host, not a
		// private network) but external egress NOT permitted by default ⇒ every
		// passage is restricted ⇒ the gate must refuse WITHOUT transport, so the
		// unroutable endpoint never produces generation_failed.
		process.env.DEDALO_RAG_LLM_ENDPOINT = 'http://203.0.113.9:1/nope';
		try {
			const res = await ragApiActions.ask(askRqo({ query: 'moneda de bronce', limit: 5 }), {
				principal: SUPERUSER,
			} as Ctx);
			expect(res.body.msg).toBe(RESTRICTED_MSG);
			// no transport happened ⇒ NOT the rag.generation_failed throw, i.e. a success envelope
			expect(res.body.ok).toBe(true);
			expect((res.body.data as { restricted?: boolean }).restricted).toBe(true);
		} finally {
			// assigning undefined coerces to the STRING 'undefined' — only delete truly unsets the key
			delete process.env.DEDALO_RAG_LLM_ENDPOINT;
		}
	});
});

/**
 * RDA-1557: the door hands runAsk the contributor policy. One public host record, one
 * passage: with a forbidden section's text in it nothing is sent, without it the model is
 * called. The endpoint is off premises, so the transport is a recorder, never a socket.
 */
describe('dd_rag_api ask: a forbidden CONTRIBUTING section', () => {
	const QUERY = 'dracma con caballo alado y leyenda griega';
	const keys = {
		DEDALO_RAG_LLM_ENDPOINT: 'http://203.0.113.9:1/v1/chat/completions',
		DEDALO_RAG_ALLOW_EXTERNAL_PROVIDER_DEFAULT: 'true',
		DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS: '["test65"]',
	};

	test('its text in a public record is never sent (RDA-1557)', async () => {
		const [embedding] = await getEmbeddingProvider().embed([QUERY]);
		const plant = ([contributor, component]: readonly [string, string]) =>
			upsertEmbeddingRows([
				{
					sectionTipo: SECTION_TIPO,
					sectionId: COIN_ID,
					componentTipo: `rag:${EMBED_GROUP}`,
					lang: DOC_LANG,
					chunkIndex: 0,
					provider: 'deterministic',
					model: 'det-hash-v1',
					dimension: (embedding as number[]).length,
					embedding: embedding as number[],
					sourceHash: contributor,
					sourceText: QUERY,
					tokenCount: 8,
					modality: 'text',
					sourceKind: 'component',
					egressClass: 'public',
					parentKey: null,
					chunkMeta: {
						contributors: [
							{
								componentTipo: TEXT_COMPONENT,
								sectionTipos: [SECTION_TIPO, contributor],
								targetRecords: [],
								gated: [{ sectionTipo: contributor, componentTipo: component }],
							},
						],
					},
				},
			]);
		const prior = Object.fromEntries(Object.keys(keys).map((key) => [key, process.env[key]]));
		const sent = spyOn(globalThis, 'fetch').mockImplementation((async () =>
			Response.json({
				choices: [{ message: { content: 'una dracma [source_0]' } }],
			})) as unknown as typeof fetch);
		const ask = async (contributor: readonly [string, string]) => {
			await plant(contributor);
			sent.mockClear();
			const res = await ragApiActions.ask(askRqo({ query: QUERY, limit: 1 }), {
				principal: SUPERUSER,
			} as Ctx);
			return { sent: sent.mock.calls.length, msg: res.body.msg };
		};
		Object.assign(process.env, keys);
		try {
			expect(await ask(['test65', 'test159'])).toEqual({ sent: 0, msg: RESTRICTED_MSG });
			expect(await ask(['test3', 'test52'])).toEqual({ sent: 1, msg: 'ok' });
		} finally {
			sent.mockRestore();
			for (const [key, value] of Object.entries(prior)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await deleteRecordChunks(SECTION_TIPO, COIN_ID);
			await offlineIndexer().indexRecord({ sectionTipo: SECTION_TIPO, sectionId: COIN_ID });
		}
	});
});

/**
 * RCY-086 / RCY-088 (RC delta re-audit 2026-12-11): what an ask reserves is an
 * UPPER BOUND of what it sends. Before, the door reserved a fixed
 * context-budget + output figure while (a) the query was sent whole whatever
 * its size and (b) the context was fitted by chars/4, which under-counts
 * whitespace-free CJK text several times — so the provider was billed past the
 * reservation, and N concurrent asks passed the limit check at that figure.
 */
describe('ask spend: reserve what is sent (RCY-086 / RCY-088)', () => {
	const errorCodeOf = async (promise: Promise<unknown>): Promise<string> => {
		try {
			await promise;
			return 'admitted';
		} catch (error) {
			return error instanceof DedaloError ? error.code : `untyped: ${String(error)}`;
		}
	};

	test('the ceiling bounds the bytes the HTTP provider puts on the wire — CJK context included', async () => {
		// ~48k CJK chars: chars/4 = 12000 "tokens" (the whole default budget), 144 KB of UTF-8.
		const cjk = '青銅貨幣騎馬像伊比利亞銘文'.repeat(3_700);
		const passages: LlmPassage[] = [{ sectionTipo: 'test2', sectionId: 1, sourceText: cjk }];
		const opts = {
			system: 'system prompt',
			prompt: '這枚硬幣是哪裡鑄造的？',
			context: `\n[source_0]\n${cjk}\n`,
			passages,
			maxTokens: 1024,
		};
		let sent = 0;
		const provider = new HttpLlmProvider({
			endpoint: 'http://127.0.0.1:1/v1/chat/completions',
			model: 'offline',
			fetchImpl: (async (_url: string, init: { body: string }) => {
				const body = JSON.parse(init.body) as { messages: { content: string }[] };
				for (const message of body.messages) sent += Buffer.byteLength(message.content, 'utf8');
				return Response.json({ choices: [{ message: { content: 'ok' } }] });
			}) as unknown as typeof fetch,
		});
		await provider.generate(opts);
		const ceiling = generationTokenCeiling(opts);
		expect(ceiling).toBeGreaterThanOrEqual(sent + 1024);
		// The old reservation (budget + output) is passed several times over by this one call.
		expect(sent).toBeGreaterThan(3 * 12_000);
	});

	test('runAsk reserves the ceiling of the generation BEFORE calling the model', async () => {
		reservedCeilings.length = 0;
		const local = new StubLlmProvider();
		await runAsk(
			{ principal: SUPERUSER, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
			baseDeps(local),
		);
		expect(local.calls.length).toBe(1);
		expect(reservedCeilings).toEqual([generationTokenCeiling(local.calls[0] as never)]);
	});

	test('a refused reservation calls no model (the refusal propagates)', async () => {
		const local = new StubLlmProvider();
		const code = await errorCodeOf(
			runAsk(
				{ principal: SUPERUSER, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
				{
					...baseDeps(local),
					reserveGeneration: async () => {
						throw new DedaloError('ai.budget_exhausted');
					},
				},
			),
		);
		expect(code).toBe('ai.budget_exhausted');
		expect(local.calls.length).toBe(0);
	});

	test('a query that leaves no room in the context budget is refused, never sent over it', async () => {
		const local = new StubLlmProvider();
		const code = await errorCodeOf(
			runAsk(
				{ principal: SUPERUSER, query: 'moneda de bronce', sectionTipos: [SECTION_TIPO], topK: 5 },
				{ ...baseDeps(local), contextTokenBudget: 40 },
			),
		);
		expect(code).toBe('request.invalid_options');
		expect(local.calls.length).toBe(0);
	});

	test('the doors refuse a query over RAG_QUERY_MAX_BYTES before anything is charged', async () => {
		await sweepAiSpendLedger([SUPERUSER.userId]);
		const long = 'moneda '.repeat(Math.ceil(RAG_QUERY_MAX_BYTES / 7) + 1);
		for (const action of ['ask', 'semantic_search', 'retrieve', 'get_agent_context'] as const) {
			const code = await errorCodeOf(
				ragApiActions[action](askRqo({ query: long, limit: 5 }), { principal: SUPERUSER } as Ctx),
			);
			expect({ action, code }).toEqual({ action, code: 'request.invalid_options' });
		}
		expect(await readAiSpend(SUPERUSER)).toEqual({ runs: 0, tokens: 0, embeds: 0, vision: 0 });
	});

	test('the doors refuse a NUL in the query or the scope before anything is charged (RDA-219)', async () => {
		await sweepAiSpendLedger([SUPERUSER.userId]);
		for (const action of ['ask', 'semantic_search', 'retrieve', 'get_agent_context'] as const) {
			const code = await errorCodeOf(
				ragApiActions[action](askRqo({ query: 'moneda\u0000', limit: 5 }), {
					principal: SUPERUSER,
				} as Ctx),
			);
			expect({ action, code }).toEqual({ action, code: 'request.invalid_data' });
		}
		for (const action of ['semantic_search', 'retrieve'] as const) {
			const rqo = askRqo({ query: 'moneda', section_tipo: ['test3\u0000'], limit: 5 });
			const code = await errorCodeOf(ragApiActions[action](rqo, { principal: SUPERUSER } as Ctx));
			expect({ action, code }).toEqual({ action, code: 'request.invalid_data' });
		}
		expect(await readAiSpend(SUPERUSER)).toEqual({ runs: 0, tokens: 0, embeds: 0, vision: 0 });
	});

	test('a seed or a view the vector store cannot bind is a typed refusal, on every seeded action (RDA-791)', async () => {
		const answerOf = async (
			action: 'similar_to' | 'similar_objects' | 'characterize_object',
			options: Record<string, unknown>,
		) => errorCodeOf(ragApiActions[action](askRqo(options), { principal: SUPERUSER } as Ctx));
		const prior = process.env.DEDALO_RAG_MEDIA_ENABLED;
		process.env.DEDALO_RAG_MEDIA_ENABLED = 'true';
		try {
			for (const action of ['similar_to', 'similar_objects', 'characterize_object'] as const) {
				for (const seed of [
					{ section_tipo: 'test3\u0000', section_id: 1 },
					{ section_tipo: 'not a tipo', section_id: 1 },
					{ section_tipo: 'test3', section_id: 99_999_999_999 },
					{ section_tipo: 'test3', section_id: '99999999999' },
					{ section_tipo: 'test3', section_id: 1.5 },
					{ section_tipo: 'test3', section_id: true },
				]) {
					const code = await answerOf(action, seed);
					expect({ action, seed, code }).toEqual({ action, seed, code: 'request.invalid_options' });
				}
			}
			const seed = { section_tipo: 'test3', section_id: 1 };
			expect(await answerOf('similar_objects', { ...seed, view: 'obverse\u0000x' })).toBe(
				'request.invalid_data',
			);
		} finally {
			if (prior === undefined) delete process.env.DEDALO_RAG_MEDIA_ENABLED;
			else process.env.DEDALO_RAG_MEDIA_ENABLED = prior;
		}
	});

	test('an answer runs with the limits the settings reference states as defaults (OQ-1)', () => {
		const stated = (key: string) => CONFIG_CATALOG[key]?.default;
		const running = askRuntimeConfigFromEnv({});
		expect(running.contextTokenBudget).toBe(stated('DEDALO_RAG_CONTEXT_TOKEN_BUDGET') as number);
		expect(running.maxOutputTokens).toBe(stated('DEDALO_RAG_LLM_MAX_OUTPUT_TOKENS') as number);
	});

	test('a number key that is not a plain number reads as its default, never as its first digits (OQ-1)', () => {
		// The log line is said once per process: config_number_reader_native holds it.
		const KEY = 'DEDALO_RAG_CONTEXT_TOKEN_BUDGET';
		const saved = process.env[KEY];
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			process.env[KEY] = '7 thousand';
			const budget = askRuntimeConfigFromEnv(defaultRagEnv()).contextTokenBudget;
			expect(budget).toBe(CONFIG_CATALOG[KEY]?.default as number);
			process.env[KEY] = '7000';
			expect(askRuntimeConfigFromEnv(defaultRagEnv()).contextTokenBudget).toBe(7000);
		} finally {
			errors.mockRestore();
			if (saved === undefined) delete process.env[KEY];
			else process.env[KEY] = saved;
		}
	});

	test('a grounded ask settles the ledger to the reported usage (base + top-up net out)', async () => {
		await sweepAiSpendLedger([SUPERUSER.userId]);
		// A budget small enough that the request's byte ceiling passes the base
		// reservation (budget + output): the TOP-UP leg runs and must net out.
		const prior = process.env.DEDALO_RAG_CONTEXT_TOKEN_BUDGET;
		process.env.DEDALO_RAG_CONTEXT_TOKEN_BUDGET = '300';
		let res: Awaited<ReturnType<typeof ragApiActions.ask>>;
		try {
			res = await ragApiActions.ask(askRqo({ query: 'moneda de bronce con jinete', limit: 5 }), {
				principal: SUPERUSER,
			} as Ctx);
		} finally {
			if (prior === undefined) delete process.env.DEDALO_RAG_CONTEXT_TOKEN_BUDGET;
			else process.env.DEDALO_RAG_CONTEXT_TOKEN_BUDGET = prior;
		}
		const result = res.body.data as { grounded: boolean; usage?: Record<string, number> };
		expect(result.grounded).toBe(true);
		const usage = result.usage ?? {};
		const reported = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
		expect(reported).toBeGreaterThan(0);
		expect(await readAiSpend(SUPERUSER)).toEqual({
			runs: 1,
			tokens: reported,
			embeds: 1,
			vision: 0,
		});
	});
});
