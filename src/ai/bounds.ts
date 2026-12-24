/**
 * AI REQUEST BOUNDS — every size a caller (a user, or a model acting for one)
 * can drive inside the AI subsystem is capped HERE, once (RC deep audit
 * 2026-11-29, W10: RCX-028 tool fan-out, RCX-029 cluster top-k, RCX-033
 * similarity seeds, RCX-031 chunk size).
 *
 * Each bound is a typed number with a HARD ceiling: where an operator may tune
 * it, the config catalog key is clamped to [1, ceiling] by the reader
 * (`readNumber` applies the catalog `clamp`), so no configuration makes a
 * bound unbounded. Fixed bounds are plain constants.
 *
 * This module is the AI slice of the request-bound policy (REMEDIATION W3):
 * W3's shared bound module may absorb it whole — callers import the named
 * functions, never the numbers' spellings.
 *
 * Gates: test/unit/ai_bounds_native.test.ts (adversarial sizes at every door
 * that takes one of these).
 */

import { readNumber } from '../config/readers.ts';
import { DedaloError } from '../core/errors/dedalo_error.ts';

/** Hard ceilings (the catalog clamps cite these). */
export const AI_HARD_CEILINGS = Object.freeze({
	/** Model-requested tool calls executed in ONE agent turn. */
	toolCallsPerTurn: 32,
	/** Tool calls of one turn running at the same time. */
	toolConcurrency: 8,
	/** Stored seed vectors one similarity query searches with. */
	similarSeeds: 32,
});

/** The most model-requested tool calls ONE agent turn executes (the rest are refused). */
export function agentToolCallsPerTurn(): number {
	return Math.trunc(readNumber('DEDALO_AGENT_MAX_TOOL_CALLS_PER_TURN'));
}

/** How many of one turn's tool calls run at the same time. */
export function agentToolConcurrency(): number {
	return Math.trunc(readNumber('DEDALO_AGENT_TOOL_CONCURRENCY'));
}

/** The most stored seed chunks one `similar_to` query searches with. */
export function similarSeedLimit(): number {
	return Math.trunc(readNumber('DEDALO_RAG_SIMILAR_MAX_SEEDS'));
}

/** setTimeout's largest delay (a signed 32-bit millisecond count); a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A provider timeout in SECONDS as timer milliseconds, held at the longest wait a timer
 * takes (RDA-1356); undefined when it is not a positive number (the caller's default stands).
 */
export function timerMsFromSeconds(seconds: number): number | undefined {
	if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
	return Math.min(Math.trunc(seconds * 1000), MAX_TIMER_MS);
}

/** Seed scans of one `similar_to` running at once (the RAG pool holds 4 connections). */
export const SIMILAR_SCAN_CONCURRENCY = 2;

/**
 * The largest tool result (JSON chars) the agent feeds back to a model; a
 * larger one is refused as a result (the model is told to narrow the call).
 */
export const AGENT_TOOL_RESULT_MAX_CHARS = 65_536;

/** The most tool-result chars one agent turn feeds back, all results together. */
export const AGENT_TURN_RESULTS_MAX_CHARS = 262_144;

/**
 * The largest chunk (tokens) the RAG chunker emits, whatever a component's
 * ontology `properties.rag` or the catalog asks: the input window of the
 * supported text embedding models (bge-m3 reads 8192), so no chunk is
 * truncated by the embedder.
 */
export const CHUNK_TOKENS_CEILING = 8_192;

/**
 * The largest RAG QUERY (UTF-8 bytes) any retrieval door embeds, searches
 * lexically, or sends to a generation model (RCY-086): a question, not a
 * document. Before, only the 8 MiB body cap bounded it, and `ask` sent a query
 * of any size whole to the external LLM after reserving a fixed amount.
 * Enforced at the retrieval layer every caller goes through
 * (`assertRagQueryBound`: hybridCandidates, searchByTextImage) and at the
 * dd_rag_api doors before anything is charged.
 */
export const RAG_QUERY_MAX_BYTES = 4_096;

/**
 * Refuse request text the vector database cannot bind (a NUL character): its pool is not
 * the matrix one, so nothing typed the driver's refusal and it answered an untyped 500
 * (RDA-219). The query and the `section_tipo` scope are the texts a caller authors.
 */
export function assertRagBindable(text: string): void {
	if (!text.includes('\u0000')) return;
	throw new DedaloError('request.invalid_data', {
		publicMessage: 'The request carries a character that cannot be searched (NUL, U+0000).',
	});
}

/** Refuse a RAG query that is unbindable or over RAG_QUERY_MAX_BYTES (typed, before any work). */
export function assertRagQueryBound(query: string): void {
	assertRagBindable(query);
	const bytes = Buffer.byteLength(query, 'utf8');
	if (bytes <= RAG_QUERY_MAX_BYTES) return;
	throw new DedaloError('request.invalid_options', {
		publicMessage: `The query is too long (${bytes} bytes; at most ${RAG_QUERY_MAX_BYTES}): ask a question, not a document.`,
	});
}

/**
 * The most records ONE clustering run considers, whatever cap a caller asks
 * for (RCY-084): the run is quadratic in the pool. Clamped in `clusterRecords`,
 * the one door every cluster run passes.
 */
export const CLUSTER_POOL_CAP_MAX = 2_000;

/** The most neighbours a cluster node asks the image index for. */
export const CLUSTER_NEIGHBOUR_TOP_K_MAX = 50;

/**
 * The most adjacency visits ONE cluster's `maxChainHops` may spend (RCY-084):
 * a cluster can hold the whole pool (2000 members × 2·top-k links), and the
 * all-pairs answer blocked the event loop for 10–24 s. Past this budget the
 * diameter is reported as a proven lower bound, flagged not exact
 * (`src/ai/identify/graph_diameter.ts`). ~4M visits ≈ 0.1 s.
 */
export const CLUSTER_DIAMETER_WORK_MAX = 4_000_000;

/**
 * The most bytes ONE model-provider response body may carry (RCY-238): the LLM
 * answer, an embedding batch, a streamed agent turn. Read through
 * `src/ai/provider_body.ts` under the caller's deadline; past it the read is
 * cancelled and fails — a runaway or hostile endpoint cannot stream an
 * unbounded body into memory.
 */
export const AI_PROVIDER_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;

/** The most bytes of a provider's ERROR body kept for the diagnostic message. */
export const AI_PROVIDER_ERROR_DETAIL_MAX_BYTES = 4_096;

/**
 * The most rows ONE vector-store query returns, whatever LIMIT a caller
 * computed (dense or lexical): the floor under every retrieval size.
 */
export const VECTOR_QUERY_ROW_CEILING = 1_000;

/** How much wider each further window of a gated retrieval reads (rag/gated_window.ts). */
export const GATED_WINDOW_GROWTH = 4;

/** Records one visibility query of the RAG gate judges together. */
export const RAG_VISIBILITY_BATCH = 200;

/** Clamp a caller-computed row count to [1, VECTOR_QUERY_ROW_CEILING]. */
export function boundedRowLimit(requested: number): number {
	const finite = Number.isFinite(requested) ? Math.trunc(requested) : 1;
	return Math.min(Math.max(finite, 1), VECTOR_QUERY_ROW_CEILING);
}

/**
 * Map `items` through `fn` with at most `limit` calls in flight, results in
 * input order (never Promise.all over a caller-sized list).
 */
export async function mapBounded<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index] as T, index);
		}
	};
	const width = Math.max(1, Math.min(Math.trunc(limit), items.length));
	await Promise.all(Array.from({ length: width }, worker));
	return results;
}
