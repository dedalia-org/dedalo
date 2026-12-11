/**
 * Gate (RCY-082, RC delta re-audit 2026-12-11): what an AI spend settlement
 * charges is EVERY token category the provider reported. Before, each adapter
 * copied a named subset (input / output / cache reads) and Anthropic's
 * `cache_creation_input_tokens` — under the provider's own cache breakpoints,
 * nearly every input token of a turn — was refunded at settlement, so the
 * daily token limit stopped bounding ordinary use.
 *
 * Driven through the REAL adapters (offline): AnthropicProvider over its
 * transport seam, OpenAiCompatProvider and the RAG HttpLlmProvider over an
 * injected fetch, then the agent loop's settlement and the ask door's
 * settlement figure. No network, no key.
 */

import { describe, expect, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import { AnthropicProvider } from '../../src/ai/agent/anthropic_provider.ts';
import type { AgentLlmProvider } from '../../src/ai/agent/llm_provider.ts';
import { runAgent } from '../../src/ai/agent/loop.ts';
import { OpenAiCompatProvider } from '../../src/ai/agent/openai_compat_provider.ts';
import { askUsageTokens } from '../../src/ai/rag/api.ts';
import { HttpLlmProvider } from '../../src/ai/rag/llm_provider.ts';
import { billedTokensOf } from '../../src/ai/usage_tokens.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { recordingMeter } from '../helpers/agent_meter.ts';

const USER: Principal = { userId: 7, isGlobalAdmin: false, isDeveloper: false };

/** A turn whose prompt was written to the cache: almost nothing is plain input. */
const ANTHROPIC_USAGE = {
	input_tokens: 4,
	output_tokens: 2_000,
	cache_creation_input_tokens: 60_000,
	cache_read_input_tokens: 1_500,
	cache_creation: { ephemeral_5m_input_tokens: 60_000, ephemeral_1h_input_tokens: 0 },
	server_tool_use: null,
	service_tier: 'standard',
};
const ANTHROPIC_BILLED = 4 + 2_000 + 60_000 + 1_500;

/** An offline `messages` client answering one end_turn message with `usage`. */
function anthropicClient(usage: Record<string, unknown>): Pick<Anthropic, 'messages'> {
	const message = {
		id: 'msg_offline',
		type: 'message',
		role: 'assistant',
		model: 'offline',
		content: [{ type: 'text', text: 'done', citations: null }],
		stop_reason: 'end_turn',
		stop_sequence: null,
		usage,
	};
	const messages = {
		stream: () => ({ on: () => undefined, finalMessage: async () => message }),
	};
	return { messages } as unknown as Pick<Anthropic, 'messages'>;
}

function jsonFetch(body: unknown): typeof fetch {
	return (async () =>
		new Response(JSON.stringify(body), {
			status: 200,
			headers: { 'content-type': 'application/json' },
		})) as unknown as typeof fetch;
}

async function settledBy(provider: AgentLlmProvider): Promise<(number | null)[]> {
	const meter = recordingMeter(1_000);
	await runAgent(USER, 'q', provider, { meter });
	return meter.log.settled;
}

describe('billedTokensOf — the whole usage object, never a named subset', () => {
	test('Anthropic: input + output + cache writes + cache reads (nested breakdown not added twice)', () => {
		expect(billedTokensOf(ANTHROPIC_USAGE)).toBe(ANTHROPIC_BILLED);
	});
	test('OpenAI-compatible: prompt + completion, floored by total_tokens', () => {
		expect(billedTokensOf({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 })).toBe(
			120,
		);
		expect(billedTokensOf({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 500 })).toBe(
			500,
		);
		expect(
			billedTokensOf({
				prompt_tokens: 100,
				completion_tokens: 20,
				prompt_tokens_details: { cached_tokens: 90 },
			}),
		).toBe(120);
	});
	test('a category no adapter names still counts', () => {
		expect(billedTokensOf({ input_tokens: 1, some_future_input_tokens: 999 })).toBe(1_000);
	});
	test('nothing reported → null (the reservation stays charged)', () => {
		expect(billedTokensOf({})).toBeNull();
		expect(billedTokensOf(undefined)).toBeNull();
		expect(billedTokensOf({ input_tokens: Number.NaN, output_tokens: -1 })).toBeNull();
	});
});

describe('agent settlement charges every reported category (RCY-082)', () => {
	test('AnthropicProvider: a cache-writing turn settles its whole billed input', async () => {
		const provider = new AnthropicProvider({
			model: 'offline',
			maxTokens: 1_000,
			client: anthropicClient(ANTHROPIC_USAGE),
		});
		expect(await settledBy(provider)).toEqual([ANTHROPIC_BILLED]);
	});

	test('OpenAiCompatProvider: an Anthropic-shaped usage from a compatible endpoint is not trimmed', async () => {
		const provider = new OpenAiCompatProvider({
			endpoint: 'http://127.0.0.1:1/v1/chat/completions',
			model: 'offline',
			fetchImpl: jsonFetch({
				choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
				usage: { input_tokens: 4, output_tokens: 20, cache_creation_input_tokens: 9_000 },
			}),
		});
		expect(await settledBy(provider)).toEqual([9_024]);
	});
});

describe('RAG ask settlement charges every reported category (RCY-082)', () => {
	test('HttpLlmProvider usage → askUsageTokens is the billed total', async () => {
		const provider = new HttpLlmProvider({
			endpoint: 'http://127.0.0.1:1/v1/chat/completions',
			model: 'offline',
			fetchImpl: jsonFetch({
				choices: [{ message: { content: 'answer' } }],
				usage: { input_tokens: 5, output_tokens: 10, cache_creation_input_tokens: 1_000 },
			}),
		});
		const result = await provider.generate({
			system: 's',
			prompt: 'q',
			context: 'c',
			passages: [],
		});
		expect(askUsageTokens(result.usage)).toBe(1_015);
	});
	test('a reported total floors the named parts; nothing reported stays undefined', () => {
		expect(askUsageTokens({ inputTokens: 5, outputTokens: 10, totalTokens: 50 })).toBe(50);
		expect(askUsageTokens({ inputTokens: 5, outputTokens: 10 })).toBe(15);
		expect(askUsageTokens(undefined)).toBeUndefined();
	});
});
