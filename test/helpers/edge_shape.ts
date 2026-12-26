/**
 * THE SHAPE EVERY ANSWER LEAVES THE EDGE WITH — the engine header set and the door's
 * cache class — and the one way a gate states that it measured a door's SUCCESS.
 *
 * edge_routes_native measures every door it can serve itself. A door whose success needs
 * another gate's situation (a stubbed tile provider, a built export) is measured THERE,
 * through {@link measureEdgeSuccess}, and edge_routes_native requires that call by door id:
 * a gate that is named but measures nothing is red (RDA-1562).
 */

import { expect } from 'bun:test';
import { finalizeEdgeResponse } from '../../src/core/edge/finalize.ts';
import { EDGE_ROUTES, type EdgeRoute, type EdgeRouteId } from '../../src/core/edge/routes.ts';

const HEADER_SET = [
	'X-Content-Type-Options',
	'X-Frame-Options',
	'Referrer-Policy',
	'Content-Security-Policy',
];

/**
 * The doors whose success may be stored by NO cache, stated here and not read from the
 * table: a class moved from `no-store` to `handler` would otherwise move the expectation
 * with it. Record data, private files, live state.
 */
const NEVER_STORED: ReadonlySet<EdgeRouteId> = new Set<EdgeRouteId>([
	'health',
	'counters',
	'dev_media',
	'raw_view',
	'environment_view',
	'hierarchy_export',
	'seed_build',
	'ontology_io',
	'code_release',
	'staged_upload',
	'tool_http',
	'api_preflight',
	'api_upload',
	'api',
]);

function neverStored(route: EdgeRoute | null, status: number): boolean {
	return status >= 400 || route === null || NEVER_STORED.has(route.id);
}

/** The header set, and the Cache-Control the door's class allows (`route` null = no door answered). */
export function expectEdgeShape(
	route: EdgeRoute | null,
	witness: string,
	response: Response,
): void {
	for (const name of HEADER_SET) {
		expect(response.headers.get(name), `${witness}: ${name}`).not.toBeNull();
	}
	expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
	const cache = response.headers.get('Cache-Control') ?? '';
	if (neverStored(route, response.status)) {
		expect(cache, `${witness}: a refusal / never-stored door`).toMatch(/\bno-store\b/);
		return;
	}
	expect(cache, `${witness}: the door names its policy`).not.toBe('');
	// A revalidate door's success is storable: no-store there is a class broken.
	if (route?.cache === 'revalidate') expect(cache, witness).not.toMatch(/\bno-store\b/);
}

function routeOf(id: EdgeRouteId): EdgeRoute {
	const route = EDGE_ROUTES.find((entry) => entry.id === id);
	if (route === undefined) throw new Error(`no edge route ${id}`);
	return route;
}

/** A SUCCESS of door `id` as it left `handleRequest`: status, header set, cache class. */
export function measureEdgeSuccess(id: EdgeRouteId, response: Response): void {
	expect(response.status, `${id}: a success is what is measured`).toBeLessThan(400);
	expectEdgeShape(routeOf(id), id, response);
}

/**
 * The same for a success taken from the door's HANDLER (one whose files live in a private
 * directory a test must not write): the real edge exit is applied first.
 */
export function measureHandlerSuccess(
	id: EdgeRouteId,
	handled: Response,
	expected: { cacheControl: string },
): void {
	// Judged BEFORE the exit: the exit forces a no-store door, so only the handler's own
	// value can tell a handler that stopped setting it.
	expect(handled.headers.get('Cache-Control'), `${id}: the handler's own policy`).toBe(
		expected.cacheControl,
	);
	measureEdgeSuccess(id, finalizeEdgeResponse(handled, routeOf(id), null));
}
