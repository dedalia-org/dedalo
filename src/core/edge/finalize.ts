/**
 * THE ONE EXIT of an HTTP response (plan Q4.1, register P2-2 / P3-4; 2026-12-20).
 *
 * Every response `handleRequest` returns — a handler's success, its refusal, the
 * route-level 404 — and the process-level 500 and the holding listener's 503 leave
 * through `finalizeEdgeResponse`, which
 * applies what used to depend on which branch had built it:
 *
 *  1. THE ENGINE HEADER SET (`ENGINE_RESPONSE_HEADERS`: nosniff, frame, referrer, the
 *     page CSP), each WHERE ABSENT — so a door's own stricter value (the media sandbox
 *     CSP, the tile proxy's) wins and is never widened. The raw/environment views, the
 *     counters, the upload and tag endpoints and the tile proxy built responses without
 *     it (P2-2).
 *  2. THE CACHE CLASS of the door (routes.ts `EdgeCacheClass`). A refusal (≥ 400) must
 *     never be stored by a SHARED cache: it leaves `no-store` unless its handler set a
 *     value that already keeps shared caches out (`no-store`, or `private` — the tile
 *     proxy's absent-tile 404 is remembered by the browser alone, on purpose).
 *  3. CORS on the doors that speak it — on EVERY response of the door, the early
 *     refusals included: the body-cap / structure / schema refusals of the API carried
 *     no Access-Control-Allow-Origin, so a cross-origin client saw an opaque network
 *     error instead of the typed failure (P3-4).
 *
 * Headers are set IN PLACE: a file body keeps its zero-copy path and its length.
 * Gate: test/unit/edge_routes_native.test.ts.
 */

import { ENGINE_RESPONSE_HEADERS } from '../api/static_asset.ts';
import { corsResponseHeaders } from '../security/cors.ts';
import type { EdgeCacheClass, EdgePolicy } from './routes.ts';

/** Apply the engine header set, the cache class and CORS to `response` (in place) and return it. */
export function finalizeEdgeResponse(
	response: Response,
	policy: EdgePolicy,
	request: Request | null,
): Response {
	const headers = response.headers;
	for (const [name, value] of Object.entries(ENGINE_RESPONSE_HEADERS)) {
		if (!headers.has(name)) headers.set(name, value);
	}
	headers.set('Cache-Control', cacheControlFor(policy.cache, response.status, headers));
	if (policy.cors && request !== null) applyCors(headers, request);
	return response;
}

/** The Cache-Control a response leaves with, from its door's class, its status and its own value. */
function cacheControlFor(cache: EdgeCacheClass, status: number, headers: Headers): string {
	const own = headers.get('Cache-Control');
	if (cache === 'no-store') return forbidsStorage(own) ? own : 'no-store';
	if (status >= 400) return keepsSharedCachesOut(own) ? own : 'no-store';
	return own ?? successDefault(cache);
}

/** A success with no value of its own: `revalidate` may be kept if re-asked; the rest may not. */
function successDefault(cache: EdgeCacheClass): string {
	return cache === 'revalidate' ? 'no-cache' : 'no-store';
}

function forbidsStorage(value: string | null): value is string {
	return value !== null && /\bno-store\b/i.test(value);
}

/** `no-store`, or `private` (only the user's own browser may keep it). */
function keepsSharedCachesOut(value: string | null): value is string {
	return value !== null && /\b(no-store|private)\b/i.test(value);
}

/** CORS where absent; `Vary` gains `Origin` beside what the handler already varies on. */
function applyCors(headers: Headers, request: Request): void {
	for (const [name, value] of Object.entries(corsResponseHeaders(request))) {
		if (name.toLowerCase() === 'vary') appendVary(headers, value);
		else if (!headers.has(name)) headers.set(name, value);
	}
}

function appendVary(headers: Headers, token: string): void {
	const current = headers.get('Vary');
	if (current === null) {
		headers.set('Vary', token);
		return;
	}
	const tokens = current.split(',').map((part) => part.trim().toLowerCase());
	if (!tokens.includes(token.toLowerCase())) headers.set('Vary', `${current}, ${token}`);
}

export const __test = { cacheControlFor };
