/**
 * THE HTTP-LAYER FAILURE DOOR (engineering/ERRORS_SPEC.md §4; plan Q4.1, 2026-12-20).
 *
 * A typed failure as the JSON envelope — converter-made (toErrorEnvelope: registry
 * status, envelope v2), with `Retry-After` when the code carries one. Nothing
 * hand-builds a body; the detail of an unexpected throw is logged server-side and the
 * wire gets the registry message + request_id, never a raw stack (API-01).
 *
 * Every door that refuses on its own (the raw/environment views, counters, the tile
 * proxy, labels, the tag factory, the upload endpoint, the lib/tool/model/release file
 * servers) builds its refusal here; the edge (finalize.ts) then adds the header set,
 * `no-store` and CORS. Its own module, importing the converter only, so a subsystem can
 * use it without reaching into the edge's header and CORS dependencies.
 */

import type { ErrorEnvelopeContext } from '../errors/convert.ts';
import { toErrorEnvelope } from '../errors/index.ts';

/** Any throw → the converter's envelope as a JSON Response (headers: the edge's job). */
export function edgeFailureResponse(
	error: unknown,
	requestId: string,
	context: Omit<ErrorEnvelopeContext, 'requestId'> = {},
): Response {
	const converted = toErrorEnvelope(error, { ...context, requestId });
	const response = new Response(JSON.stringify(converted.body), {
		status: converted.status,
		headers: { 'Content-Type': 'application/json' },
	});
	if (converted.retryAfterMs !== undefined) {
		response.headers.set('Retry-After', String(Math.ceil(converted.retryAfterMs / 1000)));
	}
	return response;
}
