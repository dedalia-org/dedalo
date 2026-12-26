/**
 * The request handler: the middleware composition, without the process around it.
 *
 * Its own module so a gate can drive EXACTLY the chain production serves — every layer, in
 * this order — without index.ts binding a port at import (RCX-117: the MCP stream hang lived
 * in the composition, and nothing tested GET on the MCP path through it).
 *
 * The composition ORDER below is load-bearing, not stylistic. Middlewares here are
 * plain handler wrappers, so the request travels inward through them and the response
 * travels back outward in reverse. Reading the chain from the outside in:
 *
 *   withoutHeadBody → withDeadlineScope → withCompression → withTiming → withRequestId → withHttpCache → (routing)
 *
 * Which means on the way OUT the response passes: http-cache → request-id → timing →
 * compression. Two invariants fall out of that and would break if the layers were
 * reordered:
 *
 *   1. Compression is the outermost layer that touches the response, so the ETag layer only ever sees the uncompressed
 *      body. One resource therefore hashes to one ETag no matter which encoding the
 *      client negotiated — put compression inside, and gzip and identity clients would
 *      be handed different validators for identical data.
 *   2. Timing is OUTSIDE the ETag layer. It only sets the `X-Response-Time` header now
 *      (it no longer rewrites the body — RCX-118), so the order is no longer what keeps
 *      the ETag stable; it still measures the whole chain inside it.
 *
 * The deadline scope is outside them all: REQUEST_TIMEOUT_MS covers what every layer awaits, the
 * compression of a large body included (RDA-423).
 *
 * A 304 is minted in the innermost layer with an empty body; the outer layers only add
 * headers to it (compress explicitly passes 204/304 through), so it stays bodiless. Note
 * the ETag saves bandwidth, not work: the body was fully generated before it was hashed —
 * which is why the size of that body is bounded where its rows are read (RCX-118).
 */

import { withCompression } from './middleware/compress';
import { handleError } from './middleware/error-handler';
import { withHttpCache } from './middleware/http-cache';
import { withRequestId } from './middleware/request-id';
import { raceWithTimeout, withDeadlineScope } from './middleware/timeout';
import { withTiming } from './middleware/timing';
import { routeRequest } from './router';
import { applyCors, handleOptions } from './security/cors';

/** Apply baseline security headers without overriding stricter route-specific values (SEC7-179). */
function applySecurityHeaders(res: Response): Response {
	if (!res.headers.has('X-Content-Type-Options')) {
		res.headers.set('X-Content-Type-Options', 'nosniff');
	}
	if (!res.headers.has('X-Frame-Options')) {
		res.headers.set('X-Frame-Options', 'DENY');
	}
	if (!res.headers.has('Referrer-Policy')) {
		res.headers.set('Referrer-Policy', 'no-referrer');
	}
	return res;
}

// ETag is computed on the uncompressed body (inside withCompression);
// a 304 short-circuits before compression.
// `compress` is a parameter only for the gate that needs a slow one.
export const createHandler = (compress?: (data: Uint8Array) => Promise<Uint8Array>) =>
	withoutHeadBody(
		withDeadlineScope(
			withCompression(withTiming(withRequestId(withHttpCache(routeOrProblem))), compress),
		),
	);

export const handler = createHandler();

/** HEAD: the headers its GET answers, the length of that body included, and no body (RDA-478). */
function withoutHeadBody(
	next: (req: Request) => Promise<Response>,
): (req: Request) => Promise<Response> {
	return async (req) => {
		const res = await next(req);
		if (req.method !== 'HEAD' || res.body === null) return res;
		const headers = new Headers(res.headers);
		headers.set('Content-Length', String((await res.arrayBuffer()).byteLength));
		return new Response(null, { status: res.status, statusText: res.statusText, headers });
	};
}

async function routeOrProblem(req: Request): Promise<Response> {
	// A CORS preflight is answered here, short of routeRequest, so it is neither
	// rate-limited nor asked for an API key: the browser sends it unprompted and
	// cannot attach credentials to it, so charging or rejecting it would only break
	// legitimate cross-origin clients.
	if (req.method === 'OPTIONS') return applySecurityHeaders(handleOptions());

	// The single catch-all: routeRequest and every handler under it signal failure by
	// throwing (ApiError subclasses, or a ZodError from a validator), and handleError
	// is what turns that into the RFC 9457 problem+json body. CORS headers are applied
	// to the error response too — an error a browser cannot read is a mystery, not a
	// diagnostic.
	try {
		return applySecurityHeaders(applyCors(await raceWithTimeout(req, () => routeRequest(req))));
	} catch (error) {
		return applySecurityHeaders(applyCors(handleError(error, req)));
	}
}
