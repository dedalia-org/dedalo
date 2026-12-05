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
 * buffered (session_gate.ts bodyCallerClass — a READ-ONLY probe): a request with
 * no live session gets `config.ops.apiJsonBodyAnonBytes` (64 KiB default — a
 * login is a name and a password), a request with one gets
 * `config.ops.apiJsonBodyAuthBytes` (8 MiB). Upload streams never come here:
 * the multipart branch has its own path and its own ceiling.
 *
 * THE PROBE PICKS A CAP AND NOTHING ELSE. The session the dispatcher runs as is
 * read AFTER the body (server.ts), so a session revoked or expired while a body
 * trickles in is not dispatched (712d168dc7 review #1/#2). And a caller whose
 * cookie names a DEAD session is answered `auth.not_logged` when its body is over
 * the anonymous cap — the dispatcher's verdict for it, the one the client answers
 * with relogin + retry — never `request.body_too_large` (review #3/#4).
 *
 * THREE CHECKS, ALL BEFORE THE PARSE:
 *  1. a declared `Content-Length` above the cap is refused without reading;
 *  2. the stream is read through THE one capped reader (ssrf_guard.ts
 *     readBytesCapped) and abandoned the moment it passes the cap — chunked
 *     transfer encoding and a lying Content-Length cannot buy more than `cap`
 *     bytes of buffer;
 *  3. the whole read has a wall-clock DEADLINE (`config.ops.apiJsonBodyReadMs`):
 *     every trickled chunk resets the server's idle timeout, so without it a
 *     slow sender held the connection (and a probe-time session class) forever.
 * Only a body that fit, in time, is decoded and handed to `JSON.parse`.
 *
 * Refusals: `request.body_too_large`, `request.body_timeout`
 * (WC-2026-12-05-api-json-body-cap) — refused, never truncated (a truncated JSON
 * document is a different request).
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import type { BodyCallerClass } from '../security/session_gate.ts';
import { readBytesCapped } from '../security/ssrf_guard.ts';

/** The two cap classes of D2. Exported for the gate; the door picks one per request. */
export interface JsonBodyCaps {
	readonly anonymousBytes: number;
	readonly authenticatedBytes: number;
}

/** Which ceiling applies: decided by whether the cookie names a LIVE session. */
export function jsonBodyCapFor(caps: JsonBodyCaps, caller: BodyCallerClass): number {
	return caller === 'live' ? caps.authenticatedBytes : caps.anonymousBytes;
}

/**
 * The refusal a body-read failure is answered with, for this caller class: a DEAD
 * session's oversize body is `auth.not_logged` (relogin + retry on the client),
 * everything else is the read's own error.
 */
export function bodyRefusalFor(error: unknown, caller: BodyCallerClass): DedaloError {
	if (!(error instanceof DedaloError)) return new DedaloError('request.malformed_body');
	if (caller === 'dead' && error.code === 'request.body_too_large')
		return new DedaloError('auth.not_logged');
	return error;
}

/** A declared Content-Length that is a non-negative integer, or null (absent / garbage → stream count decides). */
function declaredLength(request: Request): number | null {
	const header = request.headers.get('content-length');
	if (header === null || !/^\d{1,16}$/.test(header)) return null;
	return Number(header);
}

/** setTimeout's largest delay (a signed 32-bit millisecond count). */
const MAX_TIMER_MS = 2_147_483_647;

/** The body bytes, under `maxBytes` and within `deadlineMs` of wall clock. */
async function readWithin(
	body: ReadableStream<Uint8Array>,
	maxBytes: number,
	deadlineMs: number,
): Promise<Uint8Array> {
	const deadline = new AbortController();
	// A delay over 2^31-1 ms makes setTimeout fire at once (every body would time out):
	// the catalog clamps the key to an hour, and this keeps the door safe whatever it is handed.
	const delayMs = Math.min(deadlineMs, MAX_TIMER_MS);
	const timer = setTimeout(() => deadline.abort(new DedaloError('request.body_timeout')), delayMs);
	try {
		const read = await readBytesCapped(new Response(body), maxBytes, {
			signal: deadline.signal,
			onBreach: () => new DedaloError('request.body_too_large'),
		});
		return read.bytes;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Read + parse the API JSON body under `maxBytes`, within `deadlineMs`. Throws
 * `request.body_too_large` (over the cap — before any parse), `request.body_timeout`
 * (the deadline passed) or `request.malformed_body` (not JSON).
 */
export async function readJsonBodyWithin(
	request: Request,
	maxBytes: number,
	deadlineMs: number,
): Promise<unknown> {
	const declared = declaredLength(request);
	if (declared !== null && declared > maxBytes) throw new DedaloError('request.body_too_large');
	if (request.body === null) throw new DedaloError('request.malformed_body');
	const bytes = await readWithin(request.body, maxBytes, deadlineMs);
	try {
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		throw new DedaloError('request.malformed_body');
	}
}
