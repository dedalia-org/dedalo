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

/** The most neighbours a cluster node asks the image index for. */
export const CLUSTER_NEIGHBOUR_TOP_K_MAX = 50;

/**
 * The most rows ONE vector-store query returns, whatever LIMIT a caller
 * computed (dense or lexical): the floor under every retrieval size.
 */
export const VECTOR_QUERY_ROW_CEILING = 1_000;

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
