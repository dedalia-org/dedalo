/**
 * MODEL-PROVIDER BODIES ARE BOUNDED (RCY-238) — every AI provider's deadline
 * covers the response BODY, and the body is read within
 * AI_PROVIDER_RESPONSE_MAX_BYTES.
 *
 * The RAG ask provider cleared its abort timer when `fetch` resolved (on the
 * HEADERS): an endpoint — or a hung proxy — that sends headers and then stalls
 * held the ask forever (its spend reservation open), and a runaway one could
 * stream an unbounded JSON body into memory. Offline: each provider gets a
 * fetchImpl whose Response answers 200 headers and then (a) never sends a byte,
 * or (b) streams past the ceiling.
 */

import { describe, expect, test } from 'bun:test';
import { judgeTurnRequest, questionEntry } from '../../src/ai/agent/egress_door.ts';
import { OpenAiCompatProvider } from '../../src/ai/agent/openai_compat_provider.ts';
import { AI_PROVIDER_RESPONSE_MAX_BYTES } from '../../src/ai/bounds.ts';
import { SidecarEmbeddingProvider } from '../../src/ai/rag/embedding_provider.ts';
import { HttpLlmProvider } from '../../src/ai/rag/llm_provider.ts';
import { SidecarMultimodalProvider } from '../../src/ai/rag/multimodal_embedding_provider.ts';

const DEADLINE_MS = 150;
/** Generous: the old code never settled at all. */
const SETTLES_WITHIN_MS = 3_000;

/** 200 headers, then a body that never sends a byte (and never closes). */
function stallingFetch(): typeof fetch {
	return (async (_url: unknown, init?: RequestInit) => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				init?.signal?.addEventListener('abort', () =>
					controller.error(init.signal?.reason ?? new Error('aborted')),
				);
			},
		});
		return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
	}) as unknown as typeof fetch;
}

/** 200 headers, then a body twice the provider ceiling; `pulled()` = bytes the reader took. */
function floodingFetch(): { fetchImpl: typeof fetch; pulled: () => number } {
	const chunk = new Uint8Array(1024 * 1024).fill(0x20);
	let sent = 0;
	const fetchImpl = (async () => {
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent >= 2 * AI_PROVIDER_RESPONSE_MAX_BYTES) {
					controller.close();
					return;
				}
				sent += chunk.byteLength;
				controller.enqueue(chunk);
			},
		});
		return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
	}) as unknown as typeof fetch;
	return { fetchImpl, pulled: () => sent };
}

/** Settle `run` (resolve or reject) within the bound; report how. */
async function settle(
	run: () => Promise<unknown>,
): Promise<{ outcome: 'resolved' | 'rejected' | 'hung'; value: unknown }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const hung = new Promise<{ outcome: 'hung'; value: unknown }>((resolve) => {
		timer = setTimeout(() => resolve({ outcome: 'hung', value: null }), SETTLES_WITHIN_MS);
	});
	const ran = run().then(
		(value) => ({ outcome: 'resolved' as const, value }),
		(error: unknown) => ({ outcome: 'rejected' as const, value: error }),
	);
	const result = await Promise.race([ran, hung]);
	clearTimeout(timer);
	return result;
}

const PASSAGES = [
	{ sectionTipo: 'test3', sectionId: 1, componentTipo: 'test52', text: 'a', score: 1 },
];

const PROVIDERS: Record<
	string,
	{ run: (fetchImpl: typeof fetch) => Promise<unknown>; failsClosed: 'throws' | 'empty' }
> = {
	'rag ask (HttpLlmProvider)': {
		failsClosed: 'throws',
		run: (fetchImpl) =>
			new HttpLlmProvider({
				endpoint: 'http://llm.test/v1/chat',
				model: 'm',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).generate({
				system: 's',
				prompt: 'q',
				context: 'c',
				passages: PASSAGES as never,
			}),
	},
	'agent (OpenAiCompatProvider, non-streaming)': {
		failsClosed: 'throws',
		run: (fetchImpl) =>
			new OpenAiCompatProvider({
				endpoint: 'http://llm.test/v1/chat',
				model: 'm',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).createTurn(
				judgeTurnRequest(undefined, {
					system: 's',
					tools: [],
					transcript: [questionEntry(undefined, 'q', undefined, undefined)],
				}),
			),
	},
	'agent (OpenAiCompatProvider, streaming)': {
		failsClosed: 'throws',
		run: (fetchImpl) =>
			new OpenAiCompatProvider({
				endpoint: 'http://llm.test/v1/chat',
				model: 'm',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).createTurn(
				judgeTurnRequest(undefined, {
					system: 's',
					tools: [],
					transcript: [questionEntry(undefined, 'q', undefined, undefined)],
				}),
				() => {},
			),
	},
	'text embeddings (SidecarEmbeddingProvider)': {
		failsClosed: 'empty',
		run: (fetchImpl) =>
			new SidecarEmbeddingProvider({
				endpoint: 'http://embed.test',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).embed(['a']),
	},
	'image embeddings (SidecarMultimodalProvider)': {
		failsClosed: 'empty',
		run: (fetchImpl) =>
			new SidecarMultimodalProvider({
				endpoint: 'http://mm.test',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).embedTextForImageSearch(['a']),
	},
};

describe('every model-provider body is bounded in time and size (RCY-238)', () => {
	for (const [name, provider] of Object.entries(PROVIDERS)) {
		test(`${name}: a body that stalls after the headers ends at the deadline`, async () => {
			const result = await settle(() => provider.run(stallingFetch()));
			expect(result.outcome).not.toBe('hung');
			if (provider.failsClosed === 'throws') expect(result.outcome).toBe('rejected');
			else expect(result.value).toEqual([]);
		});

		test(`${name}: a body past the ceiling is refused, not buffered`, async () => {
			const flood = floodingFetch();
			const result = await settle(() => provider.run(flood.fetchImpl));
			expect(result.outcome).not.toBe('hung');
			// Cancelled AT the ceiling: the body was really read up to it (so the cap,
			// not an earlier unrelated failure, is what refused it) and never to the
			// end of a 2× body.
			expect(flood.pulled()).toBeGreaterThanOrEqual(AI_PROVIDER_RESPONSE_MAX_BYTES);
			expect(flood.pulled()).toBeLessThan(AI_PROVIDER_RESPONSE_MAX_BYTES + 4 * 1024 * 1024);
			if (provider.failsClosed === 'throws') {
				expect(result.outcome).toBe('rejected');
				expect(String((result.value as { message?: string })?.message ?? '')).toMatch(
					/too_large|exceeds/,
				);
			} else expect(result.value).toEqual([]);
		}, 20_000);
	}
});
