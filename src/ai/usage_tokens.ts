/**
 * BILLED TOKENS — one provider-reported usage object as ONE token count, the
 * figure every AI spend settlement charges (RCY-082, RC delta re-audit
 * 2026-12-11).
 *
 * WHAT WAS WRONG. Each provider adapter copied a NAMED subset of the usage
 * fields it knew (input, output, cache reads) and the settlement summed that
 * subset. Anthropic reports the tokens it wrote to the prompt cache as a
 * separate category (`cache_creation_input_tokens`) — `input_tokens` counts
 * only what follows the last cache breakpoint — so the agent ledger refunded
 * almost every input token of a turn and the daily limit stopped bounding
 * ordinary use. A named subset drops the next category the same way.
 *
 * THE LAW. The billed figure is derived from the WHOLE usage object, not from
 * a list of names: every top-level finite count whose key ends in `_tokens`
 * is a billed category (Anthropic: input / output / cache_creation_input /
 * cache_read_input; OpenAI-compatible: prompt / completion), and a reported
 * `total_tokens` is a FLOOR under that sum (OpenAI's prompt_tokens already
 * contains its cached tokens; their breakdown sits in a nested
 * `*_details` object and is never added twice). An endpoint that reports one
 * category under two aliases is OVER-charged — the conservative side of a
 * spend bound.
 *
 * `utf8TokenCeiling` (below) is the RESERVATION side of the same law.
 *
 * Callers: the agent providers (anthropic_provider.ts, openai_compat_provider.ts
 * → `AgentTurnUsage.total_tokens`) and the RAG ask provider (rag/llm_provider.ts
 * → `LlmUsage.totalTokens`). Gate: test/unit/ai_usage_tokens.test.ts.
 */

/** The billed token count of one provider usage object, or null when it reports none. */
export function billedTokensOf(usage: unknown): number | null {
	if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return null;
	let sum = 0;
	let seen = false;
	let total: number | null = null;
	for (const [key, value] of Object.entries(usage as Record<string, unknown>)) {
		if (!key.endsWith('_tokens')) continue;
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
		if (key === 'total_tokens') {
			total = value;
			continue;
		}
		sum += value;
		seen = true;
	}
	if (!seen && total === null) return null;
	return Math.max(sum, total ?? 0);
}

/**
 * An UPPER BOUND of the tokens `text` costs as model input: its UTF-8 bytes (a
 * byte-level tokenizer never emits a token for less than one byte). The one
 * definition the agent door (`requestTokenCeiling`, loop.ts) and the RAG ask
 * door (`generationTokenCeiling`, rag/llm_provider.ts) reserve by (RCY-088:
 * the ask door's chars/4 estimate under-counted whitespace-free scripts).
 */
export function utf8TokenCeiling(text: string): number {
	return Buffer.byteLength(text, 'utf8');
}
