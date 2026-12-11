/**
 * MODEL-PROVIDER RESPONSE BODIES — one bound policy for every AI provider
 * (RCY-238). A provider's deadline must cover the BODY, not only the headers:
 * `fetch` resolves on the headers, and a timer cleared there leaves
 * `response.json()` with no deadline and no byte cap (the RAG ask provider did
 * exactly that). Every body is read through the one capped reader
 * (`readBytesCapped`, the outbound doors' own), under the caller's abort signal,
 * within `AI_PROVIDER_RESPONSE_MAX_BYTES`.
 *
 * Gate: test/unit/ai_provider_body.test.ts (a body that stalls after the
 * headers → the deadline fires; an oversized body → refused; per provider).
 */

import { DedaloError } from '../core/errors/dedalo_error.ts';
import { readBytesCapped } from '../core/security/ssrf_guard.ts';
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
