/**
 * MODEL-PROVIDER RESPONSE BODIES — one bound policy for every AI provider
 * (RCY-238). A provider's deadline must cover the BODY, not only the headers:
 * `fetch` resolves on the headers, and a timer cleared there leaves
 * `response.json()` with no deadline and no byte cap (the RAG ask provider did
 * exactly that). Every body is read through the one capped reader
 * (`readBytesCapped`, the outbound doors' own), under the caller's abort signal,
 * within `AI_PROVIDER_RESPONSE_MAX_BYTES`.
 *
 * A provider driven through a vendor SDK (the Anthropic agent provider) cannot
 * read the body itself: it gets `boundedTransport` UNDER the SDK — the same
 * deadline and ceiling, applied to the bytes the SDK reads.
 *
 * Gate: test/unit/ai_provider_body.test.ts (a body that stalls after the
 * headers → the deadline fires; an oversized body → refused; per provider,
 * the SDK-driven one included).
 */

import { DedaloError } from '../core/errors/dedalo_error.ts';
import { readBytesCapped, untilAborted } from '../core/security/ssrf_guard.ts';
import { AI_PROVIDER_ERROR_DETAIL_MAX_BYTES, AI_PROVIDER_RESPONSE_MAX_BYTES } from './bounds.ts';

/**
 * Read and parse a provider's JSON body under `signal` and the byte ceiling.
 * `onBreach` is the caller's own typed error for an oversized body; an abort
 * rejects with the signal's reason; malformed JSON throws the parser's error.
 */
export async function readProviderJson(
	response: Response,
	signal: AbortSignal,
	onBreach: (maxBytes: number) => Error,
	maxBytes: number = AI_PROVIDER_RESPONSE_MAX_BYTES,
): Promise<unknown> {
	const { bytes } = await readBytesCapped(response, maxBytes, { signal, onBreach });
	return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

/** A provider body past the ceiling, for a door with no code of its own (agent turn, embeddings). */
export function providerBodyTooLarge(maxBytes: number): DedaloError {
	return new DedaloError('ai.provider_failed', {
		message: `provider response exceeds ${maxBytes} bytes`,
		coordinates: { reason: 'body_cap', max_bytes: maxBytes },
	});
}

/** The first bytes of an error body, for a diagnostic — never the whole thing; '' on failure. */
export async function readProviderErrorDetail(
	response: Response,
	signal: AbortSignal,
): Promise<string> {
	try {
		const { bytes } = await readBytesCapped(response, AI_PROVIDER_ERROR_DETAIL_MAX_BYTES, {
			signal,
			overflow: 'truncate',
		});
		return new TextDecoder().decode(bytes);
	} catch {
		return '';
	}
}

/**
 * A streamed body's running byte count against the ceiling — the streaming
 * twin of `readProviderJson` (the agent's SSE reader consumes chunks itself).
 * Returns the new total; throws `onBreach` past the ceiling.
 */
export function chargeStreamBytes(
	total: number,
	chunk: Uint8Array,
	onBreach: (maxBytes: number) => Error,
	maxBytes: number = AI_PROVIDER_RESPONSE_MAX_BYTES,
): number {
	const next = total + chunk.byteLength;
	if (next > maxBytes) throw onBreach(maxBytes);
	return next;
}

/** The idle deadline of a provider transport, as the typed error the turn rejects with. */
export function providerIdleTimeout(idleMs: number): DedaloError {
	return new DedaloError('ai.provider_failed', {
		message: `provider sent nothing for ${idleMs} ms`,
		coordinates: { reason: 'idle_timeout', idle_ms: idleMs },
	});
}

/**
 * A `fetch` for a vendor SDK whose body reading is the SDK's own (RCY-238): the
 * request and EVERY body chunk run under an idle deadline (`idleMs` with no
 * byte → abort, reason `providerIdleTimeout`), and the body is cut at
 * `maxBytes` (`onBreach`). The SDK sees the typed error as its stream's error
 * (it may wrap it — the caller unwraps the cause). A caller abort still aborts.
 * The deadline is PER ATTEMPT: an SDK that retries a failed request (a stall
 * before the headers is a connection failure to it) calls this again with a
 * fresh clock — its caller bounds the attempts (`maxRetries`).
 * A redirect is never followed: the body was judged for THIS address only
 * (egress_decision, plan Q5.4), so the SDK gets the 3xx itself, which fails its call.
 * `inner` is the test seam (absent: the global fetch — this IS the outbound
 * site, censused in outbound_fetch_tripwire).
 */
export function boundedTransport(
	inner: typeof fetch | undefined,
	idleMs: number,
	onBreach: (maxBytes: number) => Error = providerBodyTooLarge,
	maxBytes: number = AI_PROVIDER_RESPONSE_MAX_BYTES,
): typeof fetch {
	return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const controller = new AbortController();
		const outer = init?.signal ?? null;
		const relay = () => controller.abort(outer?.reason);
		if (outer?.aborted) relay();
		else outer?.addEventListener('abort', relay, { once: true });
		let timer: ReturnType<typeof setTimeout> | undefined;
		const touch = () => {
			clearTimeout(timer);
			timer = setTimeout(() => controller.abort(providerIdleTimeout(idleMs)), idleMs);
		};
		const stop = () => {
			clearTimeout(timer);
			outer?.removeEventListener('abort', relay);
		};
		touch();
		let response: Response;
		try {
			// The guard's one race primitive: the stop wins, listeners released.
			response = await untilAborted(
				(inner ?? fetch)(input, { ...init, signal: controller.signal, redirect: 'manual' }),
				controller.signal,
			);
		} catch (error) {
			stop();
			throw error;
		}
		if (response.body === null) {
			stop();
			return response;
		}
		const reader = response.body.getReader();
		let total = 0;
		const body = new ReadableStream<Uint8Array>({
			async pull(out) {
				try {
					const { done, value } = await untilAborted(reader.read(), controller.signal);
					if (done) {
						stop();
						out.close();
						return;
					}
					total = chargeStreamBytes(total, value, onBreach, maxBytes);
					touch();
					out.enqueue(value);
				} catch (error) {
					stop();
					controller.abort(error);
					await reader.cancel(error).catch(() => {});
					out.error(error);
				}
			},
			async cancel(reason) {
				stop();
				await reader.cancel(reason).catch(() => {});
			},
		});
		return new Response(body, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	}) as typeof fetch;
}
