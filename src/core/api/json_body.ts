/**
 * THE API JSON BODY DOOR — read a request body under a byte cap, THEN parse it
 * (RCX-001, owner ruling D2, 2026-12-05).
 *
 * THE DEFECT THIS CLOSES. The API branch ran `await request.json()` before the
 * session was resolved and before any size check, under the one route-blind
 * ceiling `SERVER_MAX_BODY_BYTES` (256 MiB, sized for an upload CHUNK). A
 * 64 MiB anonymous body of `[{},{},…]` measured +1.8 GB RSS and 700 ms of
 * synchronous parse; 256 MiB ≈ 7 GB — one credential-free request could OOM the
 * single engine process. The schema's scalar bounds (scalar_bounds.ts) ran on an
 * object that was already fully built, so they bounded nothing here.
 *
 * THE RULE (D2). The cap is chosen by CALLER CLASS before one body byte is
 * buffered: a request with no live session gets `config.ops.apiJsonBodyAnonBytes`
 * (64 KiB default — a login is a name and a password), a request with one gets
 * `config.ops.apiJsonBodyAuthBytes` (8 MiB). Upload streams never come here:
 * the multipart branch has its own path and its own ceiling.
 *
 * TWO CHECKS, BOTH BEFORE THE PARSE:
 *  1. a declared `Content-Length` above the cap is refused without reading;
 *  2. the stream is read with a running byte count and abandoned (reader
 *     cancelled) the moment it passes the cap — chunked transfer encoding and a
 *     lying Content-Length cannot buy more than `cap` bytes of buffer.
 * Only a body that fit is decoded and handed to `JSON.parse`.
 *
 * Refusal: `request.body_too_large` (WC-2026-12-05-api-json-body-cap) — refused,
 * never truncated (a truncated JSON document is a different request).
 */

import { DedaloError } from '../errors/dedalo_error.ts';

/** The two cap classes of D2. Exported for the gate; the door picks one per request. */
export interface JsonBodyCaps {
	readonly anonymousBytes: number;
	readonly authenticatedBytes: number;
}

/** Which ceiling applies: decided by whether a LIVE session was resolved from the cookie. */
export function jsonBodyCapFor(caps: JsonBodyCaps, hasSession: boolean): number {
	return hasSession ? caps.authenticatedBytes : caps.anonymousBytes;
}

/** A declared Content-Length that is a non-negative integer, or null (absent / garbage → stream count decides). */
function declaredLength(request: Request): number | null {
	const header = request.headers.get('content-length');
	if (header === null || !/^\d{1,16}$/.test(header)) return null;
	return Number(header);
}

/** Read the body stream into one buffer, refusing the moment it passes `maxBytes`. */
async function readCapped(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new DedaloError('request.body_too_large');
		}
		chunks.push(value);
	}
	return concatChunks(chunks, total);
}

/** One contiguous buffer from the read chunks (no copy for the common single-chunk body). */
function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
	if (chunks.length === 1) return chunks[0] as Uint8Array;
	const whole = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		whole.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return whole;
}

/**
 * Read + parse the API JSON body under `maxBytes`. Throws `request.body_too_large`
 * (over the cap — before any parse) or `request.malformed_body` (not JSON).
 */
export async function readJsonBodyWithin(request: Request, maxBytes: number): Promise<unknown> {
	const declared = declaredLength(request);
	if (declared !== null && declared > maxBytes) throw new DedaloError('request.body_too_large');
	if (request.body === null) throw new DedaloError('request.malformed_body');
	const bytes = await readCapped(request.body, maxBytes);
	try {
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		throw new DedaloError('request.malformed_body');
	}
}
