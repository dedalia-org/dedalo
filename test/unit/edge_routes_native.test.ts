/**
 * THE EDGE (plan Q4.1; register P2-2, P3-4) — every door `handleRequest` answers, measured
 * on what leaves it, never on how server.ts spells it:
 *
 *  A. EVERY DOOR of the table, through the REAL `handleRequest`: the engine header set
 *     (nosniff, frame, referrer, CSP) is on the response, and its Cache-Control is the
 *     door's class — `no-store` on every refusal and every `no-store` door's success,
 *     never `no-store` on a `revalidate` door's success. The witness map is typed
 *     complete over the table's ids (a door added without a witness does not compile),
 *     and every door has a SUCCESS witness here, or a gate in MEASURED_IN that calls
 *     `measureEdgeSuccess` for it (a refusal alone cannot measure a class: every refusal
 *     is no-store). The staged upload's success also keeps its own sandbox CSP. The process-level 500
 *     (`jsonErrorResponse`) is measured here; the holding listener's 503 in
 *     ops_health_db_down (it needs a booted server that cannot read its database). Red before Q4.1: the raw/environment
 *     views, the counters, the upload and tag endpoints and the tile proxy answered
 *     without the header set, and their refusals without `no-store` (P2-2).
 *  B. A DOOR'S OWN STRICTER VALUE WINS: the finalizer fills headers where ABSENT — a
 *     handler's own CSP and its own `no-store`-bearing Cache-Control survive; on a
 *     REFUSAL a shared-cacheable value does not, a `private` one does (the tile proxy's
 *     absent-tile 404 — its routed outcome is map_tile_proxy_native's).
 *  C. PRECEDENCE is declared, not commented: every overlap of an earlier door with a
 *     later one is in the later one's `yieldsTo`, and every `yieldsTo` names an earlier
 *     door it really overlaps (`edgePrecedenceProblems` — planted violations go red).
 *  D. CORS on EVERY response of the API doors (P3-4): the body-cap, structure and
 *     malformed-JSON refusals (each asserted by its error code) carry
 *     `Access-Control-Allow-Origin` for an allowed
 *     origin. The allowlist is read once at boot, so this leg boots a child with one
 *     configured (the serve_ontology_widget pattern); red before Q4.1 (those refusals
 *     were built before the CORS headers were attached).
 *  E. THE MASTER DOORS, SERVED: a child booted as an ontology + code master serves one
 *     file of each kind, and the answers carry the header set and `no-store`.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { vendoredHierarchyTlds } from '../../scripts/lib/hierarchy_allowlist.ts';
import { config } from '../../src/config/config.ts';
import { HIERARCHY_EXPORT_URL_PREFIX } from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import { CLIENT_LIB_URL_PREFIX } from '../../src/core/client_libs/serving.ts';
import { finalizeEdgeResponse, __test as finalizeTest } from '../../src/core/edge/finalize.ts';
import {
	EDGE_ROUTES,
	type EdgeRoute,
	type EdgeRouteId,
	edgeRouteMatches,
	__test as routesTest,
	UNROUTED_POLICY,
} from '../../src/core/edge/routes.ts';
import { SEED_BUILD_URL_PREFIX } from '../../src/core/install/seed_build_download.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { STAGED_URL_PREFIX } from '../../src/core/media/ingest/staged_files.ts';
import { AI_MODEL_URL_PREFIX } from '../../src/core/model_store/model_store.ts';
import { getServerState, setServerState } from '../../src/core/resolve/server_state.ts';
import {
	createSession,
	destroySession,
	getSession,
	SESSION_COOKIE,
} from '../../src/core/security/session_store.ts';
import { toolHttpRouteFor } from '../../src/core/tools/loader.ts';
import { CODE_RELEASE_URL_PREFIX } from '../../src/core/update/code_serving.ts';
import { createRequestContext, handleRequest, jsonErrorResponse } from '../../src/server.ts';
import { EXPORT_ARTIFACT_URL_PREFIX } from '../../tools/tool_export/server/download.ts';
import { expectEdgeShape, measureEdgeSuccess } from '../helpers/edge_shape.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const { cacheControlFor } = finalizeTest;
const { EDGE_ROUTE_IDS, MAP_TILE_PATH, edgePrecedenceProblems } = routesTest;

const ROOT = resolve(import.meta.dir, '../..');

const VENDORED_TLDS = vendoredHierarchyTlds();

const tokens: string[] = [];
function rootSession(): { cookie: string; csrf: string } {
	const token = createSession(-1, 'root', true);
	tokens.push(token);
	return { cookie: `${SESSION_COOKIE}=${token}`, csrf: getSession(token)?.csrfToken ?? '' };
}
const rootCookie = (): string => rootSession().cookie;
// A record this gate BUILDS (the raw view's success witness): a scratch test3 row, swept after.
const RAW_SCRATCH_ID = 990412;

// THE FILES the served doors answer with, all in the suite's own media root / a scratch store.
const MEDIA_REL = 'image/thumb/0/zz_edge_routes_1.jpg';
const STAGED_KEY = 'zz_edge_routes';
const UPLOAD_KEY = 'zz_edge_upload';
const MODEL = 'fixture-org/zz-edge-model';
/** An active document: what the staged door's own sandbox exists for. */
const STAGED_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg"><script>document.title="ran"</script></svg>';
const TINY_PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64',
);
const planted: string[] = [];
let modelStore = '';
const priorModelStore = process.env.DEDALO_AI_MODEL_STORE;
const priorMediaRoute = process.env.MEDIA_DEV_ROUTE_ENABLED;
let priorMediaMode: ReturnType<typeof getServerState>['media_access_mode'];

function plant(path: string, bytes: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, bytes);
	planted.push(path);
}

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

beforeAll(async () => {
	await createScratchRecord('test3', RAW_SCRATCH_ID);
	const mediaRoot = config.media.rootPath;
	if (mediaRoot === null) throw new Error('the suite arms a media root (test/preload)');
	plant(join(mediaRoot, MEDIA_REL), 'fake-media-bytes');
	plant(join(stagingDir(-1, STAGED_KEY), 'active.svg'), STAGED_SVG);
	modelStore = scratchDir('edge_models');
	plant(join(modelStore, MODEL, 'config.json'), '{"model_type":"mine"}');
	process.env.DEDALO_AI_MODEL_STORE = modelStore;
	// The media fallback answers where protection is off and the flag unset.
	priorMediaMode = getServerState().media_access_mode;
	setServerState({ media_access_mode: false });
	process.env.MEDIA_DEV_ROUTE_ENABLED = '';
});
afterAll(async () => {
	for (const token of tokens) destroySession(token);
	await cleanScratchRecord('test3', RAW_SCRATCH_ID);
	setServerState({ media_access_mode: priorMediaMode ?? null });
	restoreEnv('MEDIA_DEV_ROUTE_ENABLED', priorMediaRoute);
	restoreEnv('DEDALO_AI_MODEL_STORE', priorModelStore);
	for (const path of planted) rmSync(path, { force: true });
	for (const key of [STAGED_KEY, UPLOAD_KEY]) {
		rmSync(stagingDir(-1, key), { recursive: true, force: true });
	}
	removeScratchDir(modelStore);
});

function request(path: string, init: RequestInit & { cookie?: string } = {}): Request {
	const headers = new Headers(init.headers);
	if (init.cookie !== undefined) headers.set('cookie', init.cookie);
	return new Request(`http://localhost${path}`, { ...init, headers });
}

/** One request a door must answer, and what kind of answer it is. */
interface Witness {
	readonly name: string;
	readonly make: () => Request;
	/** `ok` = a 2xx/3xx is expected; `refusal` = a ≥ 400. */
	readonly kind: 'ok' | 'refusal';
	/** What this door's own handler adds to the edge shape. */
	readonly also?: (response: Response) => void;
}

const tagUrl = (id: string) => `/dedalo/core/component_text_area/tag/?id=${encodeURIComponent(id)}`;

/** Every door, at least one witness each — typed complete over the table's ids. */
const WITNESSES: Record<EdgeRouteId, readonly Witness[]> = {
	health: [{ name: 'liveness', make: () => request('/health'), kind: 'ok' }],
	counters: [
		{ name: 'anonymous', make: () => request('/api/v1/counters'), kind: 'refusal' },
		{ name: 'root', make: () => request('/api/v1/counters', { cookie: rootCookie() }), kind: 'ok' },
	],
	dev_media: [
		{
			name: 'anonymous media file',
			make: () => request(`/dedalo/${config.mediaDir}/image/zz_edge/none.jpg`),
			kind: 'refusal',
		},
		{
			name: 'a session, a media file this gate planted',
			make: () => request(`/dedalo/${config.mediaDir}/${MEDIA_REL}`, { cookie: rootCookie() }),
			kind: 'ok',
		},
	],
	tool_assets: [
		{
			name: 'a tool stylesheet',
			make: () => request('/dedalo/tools/tool_lang/css/tool_lang.css'),
			kind: 'ok',
		},
		{
			name: 'a missing tool file',
			make: () => request('/dedalo/tools/tool_lang/css/zz_none.css'),
			kind: 'refusal',
		},
	],
	raw_view: [
		{
			name: 'anonymous',
			make: () => request('/api/v1/raw?section_tipo=test3&section_id=1'),
			kind: 'refusal',
		},
		{
			name: 'root, a record this gate built',
			make: () =>
				request(`/api/v1/raw?section_tipo=test3&section_id=${RAW_SCRATCH_ID}`, {
					cookie: rootCookie(),
				}),
			kind: 'ok',
		},
	],
	environment_view: [
		{ name: 'anonymous', make: () => request('/api/v1/environment'), kind: 'refusal' },
		{
			name: 'root',
			make: () => request('/api/v1/environment', { cookie: rootCookie() }),
			kind: 'ok',
		},
	],
	map_tile: [
		{
			name: 'anonymous',
			make: () => request(`${MAP_TILE_PATH}?source=zz&z=1&x=1&y=1`),
			kind: 'refusal',
		},
	],
	labels: [{ name: 'the catalog', make: () => request('/api/v1/labels?lang=lg-eng'), kind: 'ok' }],
	text_area_tag: [
		{ name: 'a malformed tag id', make: () => request(tagUrl('zz-not-a-tag')), kind: 'refusal' },
		{ name: 'a drawn badge', make: () => request(tagUrl('[index-n-5]')), kind: 'ok' },
	],
	hierarchy_export: [
		{
			name: 'anonymous',
			make: () => request(`${HIERARCHY_EXPORT_URL_PREFIX}zz1.copy.gz`),
			kind: 'refusal',
		},
		{
			name: 'root, a vendored dump',
			make: () =>
				request(`${HIERARCHY_EXPORT_URL_PREFIX}${VENDORED_TLDS[0]}1.copy.gz`, {
					cookie: rootCookie(),
				}),
			kind: 'ok',
		},
	],
	seed_build: [
		{ name: 'anonymous', make: () => request(`${SEED_BUILD_URL_PREFIX}zz.gz`), kind: 'refusal' },
	],
	ontology_io: [
		{
			name: 'a missing file',
			make: () => request('/dedalo/install/import/ontology/zz_none.json'),
			kind: 'refusal',
		},
	],
	code_release: [
		{
			name: 'a missing release',
			make: () => request(`${CODE_RELEASE_URL_PREFIX}zz_none`),
			kind: 'refusal',
		},
	],
	client_lib: [
		{
			name: 'an unlisted library',
			make: () => request(`${CLIENT_LIB_URL_PREFIX}zz_none/x.js`),
			kind: 'refusal',
		},
		{
			name: 'a registered library file',
			make: () => request(`${CLIENT_LIB_URL_PREFIX}pdfjs/build/pdf.mjs`),
			kind: 'ok',
		},
	],
	ai_model: [
		{
			name: 'anonymous',
			make: () => request(`${AI_MODEL_URL_PREFIX}zz/config.json`),
			kind: 'refusal',
		},
		{
			name: 'a session, a planted model file',
			make: () => request(`${AI_MODEL_URL_PREFIX}${MODEL}/config.json`, { cookie: rootCookie() }),
			kind: 'ok',
		},
	],
	entry_redirect: [{ name: 'the root', make: () => request('/'), kind: 'ok' }],
	staged_upload: [
		{ name: 'anonymous', make: () => request(`${STAGED_URL_PREFIX}zz/x.jpg`), kind: 'refusal' },
		{
			name: 'its uploader, an active .svg',
			make: () => request(`${STAGED_URL_PREFIX}${STAGED_KEY}/active.svg`, { cookie: rootCookie() }),
			kind: 'ok',
			// Unverified bytes: the handler's sandbox, not the application's CSP the exit
			// would fill in its absence.
			also: (response) => {
				expect(response.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
				expect(response.headers.get('Cache-Control')).toBe('private, no-store');
			},
		},
	],
	tool_http: [
		{
			// A DECLARED tool route (tool_export's artifact download): the tool's own refusal,
			// not a decline handed on to client_asset (asserted below: toolHttpRouteFor).
			name: 'a declared tool route, no such artifact',
			make: () => request(`${EXPORT_ARTIFACT_URL_PREFIX}zz_edge_none`),
			kind: 'refusal',
		},
	],
	client_asset: [
		{ name: 'the application page', make: () => request('/dedalo/core/page/'), kind: 'ok' },
		{
			name: 'a missing client file',
			make: () => request('/dedalo/core/zz_none.js'),
			kind: 'refusal',
		},
	],
	api_preflight: [
		{
			// Declines without an allowed Origin (none is configured in-process): the
			// preflight's own ANSWER is measured in D, which boots an allowlist.
			name: 'no Origin (declines → the route 404)',
			make: () => request('/api/v1/json', { method: 'OPTIONS' }),
			kind: 'refusal',
		},
	],
	api_upload: [
		{
			name: 'anonymous multipart',
			make: () => {
				const form = new FormData();
				form.append('file', new Blob(['x']), 'x.txt');
				return request('/api/v1/json', { method: 'POST', body: form });
			},
			kind: 'refusal',
		},
		{
			name: 'a session with its CSRF token stages a file',
			make: () => {
				const { cookie, csrf } = rootSession();
				const form = new FormData();
				form.set('key_dir', UPLOAD_KEY);
				form.set('file_name', 'dot.png');
				form.set('chunked', 'false');
				form.set('file_to_upload', new Blob([TINY_PNG], { type: 'image/png' }), 'dot.png');
				return request('/api/v1/json', {
					method: 'POST',
					body: form,
					cookie,
					headers: { 'x-dedalo-csrf-token': csrf },
				});
			},
			kind: 'ok',
		},
	],
	api: [
		{
			name: 'anonymous get_login_context',
			make: () =>
				request('/api/v1/json', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: '{"action":"get_login_context","dd_api":"dd_utils_api","source":{},"options":{}}',
				}),
			kind: 'ok',
		},
		{
			name: 'malformed JSON',
			make: () =>
				request('/api/v1/json', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: '{not json',
				}),
			kind: 'refusal',
		},
	],
};

/**
 * The doors whose SUCCESS needs another gate's situation, and the gate that measures it.
 * Not a reason in prose: that file must CALL `measureEdgeSuccess('<door>', …)` (or
 * `measureHandlerSuccess`) on a real answer — a gate that is named and measures nothing
 * is red (RDA-1562).
 */
const MEASURED_IN: Partial<Record<EdgeRouteId, string>> = {
	// a configured geo source and a stubbed provider
	map_tile: 'test/unit/map_tile_proxy_native.test.ts',
	// a finished seed build (its real directory is the private one)
	seed_build: 'test/unit/seed_build_download_native.test.ts',
	// legs E and D of this file: a child booted as a master / with a CORS allowlist
	ontology_io: 'test/unit/edge_routes_native.test.ts',
	code_release: 'test/unit/edge_routes_native.test.ts',
	api_preflight: 'test/unit/edge_routes_native.test.ts',
	// a built export artifact owned by the session
	tool_http: 'test/unit/export_artifact_download_native.test.ts',
};

/** Does the gate at `path` CALL a measurement of door `id` (comments are not calls)? */
async function measuresSuccess(path: string, id: EdgeRouteId): Promise<boolean> {
	const code = stripComments(await Bun.file(join(ROOT, path)).text());
	return ['measureEdgeSuccess', 'measureHandlerSuccess'].some((name) =>
		code.replace(/\s/g, '').includes(`${name}('${id}',`),
	);
}

/** The door that answers: the first matching one whose answer is not a decline. */
function firstMatch(method: string, pathname: string): EdgeRoute | null {
	return EDGE_ROUTES.find((route) => edgeRouteMatches(route, method, pathname)) ?? null;
}

describe('A. every door, success and refusal, leaves with the header set and its cache class', () => {
	test('the witness map covers every door of the table', () => {
		expect(VENDORED_TLDS.length).toBeGreaterThan(10); // FLOOR: the served dump is a real one
		expect(Object.keys(WITNESSES).sort()).toEqual([...EDGE_ROUTE_IDS].sort());
		expect(EDGE_ROUTES.map((route) => route.id)).toEqual([...EDGE_ROUTE_IDS]);
	});

	test('every door has a success witness XOR a gate that MEASURES its success', async () => {
		const problems: string[] = [];
		for (const id of EDGE_ROUTE_IDS) {
			const hasOk = WITNESSES[id].some((witness) => witness.kind === 'ok');
			const gate = MEASURED_IN[id];
			if (hasOk === (gate !== undefined))
				problems.push(`${id}: ${hasOk ? 'stale exemption' : 'no success witness'}`);
			if (gate !== undefined && !(await measuresSuccess(gate, id)))
				problems.push(`${id}: ${gate} never measures its success`);
		}
		expect(problems).toEqual([]);
	});

	test('CONTROL: a gate that only NAMES a door does not measure it', async () => {
		expect(await measuresSuccess('test/unit/media_serving.test.ts', 'dev_media')).toBe(false);
	});

	test('the tool_http witness is a declared tool route (the tool answers, nothing declines)', async () => {
		expect(await toolHttpRouteFor(`${EXPORT_ARTIFACT_URL_PREFIX}zz_edge_none`)).toBeDefined();
	});

	for (const route of EDGE_ROUTES) {
		for (const witness of WITNESSES[route.id]) {
			test(`${route.id} — ${witness.name}`, async () => {
				const made = witness.make();
				const pathname = new URL(made.url).pathname;
				expect(
					edgeRouteMatches(route, made.method, pathname),
					'the witness reaches this door',
				).toBe(true);
				const response = await handleRequest(made, createRequestContext({ devListener: true }));
				if (witness.kind === 'ok')
					expect(response.status, `${route.id}: ${witness.name}`).toBeLessThan(400);
				else expect(response.status, `${route.id}: ${witness.name}`).toBeGreaterThanOrEqual(400);
				// A declining door hands the request on: judge it by the door that matched first
				// only when that door answered — the class asserted is the strictest that applies.
				expectEdgeShape(
					response.status >= 400 ? null : route,
					`${route.id}: ${witness.name}`,
					response,
				);
				witness.also?.(response);
				await response.body?.cancel();
			}, 30000);
		}
	}

	test('the route-level 404 (no door) is finalized too', async () => {
		const response = await handleRequest(request('/zz_edge_nowhere'), createRequestContext({}));
		expect(response.status).toBe(404);
		expect(firstMatch('GET', '/zz_edge_nowhere')).toBeNull();
		expectEdgeShape(null, 'unrouted', response);
	});

	test('the process-level 500 (Bun.serve error hook) is finalized too', async () => {
		const response = jsonErrorResponse();
		expect(response.status).toBe(500);
		expectEdgeShape(null, 'process 500', response);
		expect(((await response.json()) as { error?: { code?: string } }).error?.code).toBe(
			'internal.unexpected',
		);
	});
});

describe('B. the finalizer fills, never widens', () => {
	test("a door's own CSP and its own no-store survive; refusals never keep a cacheable value", () => {
		const own = new Response('x', {
			headers: {
				'Content-Security-Policy': "default-src 'none'; sandbox",
				'Cache-Control': 'private, no-store',
			},
		});
		finalizeEdgeResponse(own, { cache: 'handler', cors: false }, null);
		expect(own.headers.get('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
		expect(own.headers.get('Cache-Control')).toBe('private, no-store');
		expect(own.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');

		const refusal = new Response('x', {
			status: 404,
			headers: { 'Cache-Control': 'public, max-age=86400' },
		});
		finalizeEdgeResponse(refusal, { cache: 'handler', cors: false }, null);
		expect(refusal.headers.get('Cache-Control')).toBe('no-store');
	});

	test("a refusal's own PRIVATE lifetime survives (the browser alone may keep it), except on a no-store door", () => {
		const remembered = new Headers({ 'Cache-Control': 'private, max-age=120' });
		expect(cacheControlFor('handler', 404, remembered)).toBe('private, max-age=120');
		expect(cacheControlFor('revalidate', 404, remembered)).toBe('private, max-age=120');
		expect(cacheControlFor('no-store', 404, remembered)).toBe('no-store');
		expect(cacheControlFor('no-store', 200, remembered)).toBe('no-store');
		const shared = new Headers({ 'Cache-Control': 'public, max-age=120' });
		expect(cacheControlFor('handler', 404, shared)).toBe('no-store');
	});

	test('the cache classes at their boundaries', () => {
		const none = new Headers();
		const long = new Headers({ 'Cache-Control': 'public, max-age=31536000, immutable' });
		expect(cacheControlFor('revalidate', 200, none)).toBe('no-cache');
		expect(cacheControlFor('revalidate', 200, long)).toBe('public, max-age=31536000, immutable');
		expect(cacheControlFor('handler', 200, none)).toBe('no-store'); // fail closed
		expect(cacheControlFor('handler', 200, long)).toBe('public, max-age=31536000, immutable');
		expect(cacheControlFor('no-store', 200, long)).toBe('no-store'); // forced
		expect(cacheControlFor('revalidate', 304, none)).toBe('no-cache');
		expect(cacheControlFor('revalidate', 400, long)).toBe('no-store');
		expect(UNROUTED_POLICY).toEqual({ cache: 'no-store', cors: false });
	});
});

describe('C. precedence is declared and equals the computed overlaps', () => {
	test('the shipped table has no undeclared overlap and no stale declaration', () => {
		expect(edgePrecedenceProblems(EDGE_ROUTES)).toEqual([]);
	});

	test('planted: an undeclared overlap, a stale yieldsTo and a forward yieldsTo are each named', () => {
		const door = (
			id: EdgeRouteId,
			match: EdgeRoute['match'],
			yieldsTo: EdgeRouteId[] = [],
		): EdgeRoute => ({
			id,
			methods: ['GET'],
			match,
			cache: 'no-store',
			cors: false,
			declines: false,
			yieldsTo,
			what: 'planted',
			readDoor: { none: 'planted, answers nothing' },
		});
		expect(
			edgePrecedenceProblems([door('labels', { prefix: '/a/' }), door('api', { prefix: '/a/b/' })]),
		).toEqual(['api overlaps the earlier labels but does not declare it in yieldsTo']);
		expect(
			edgePrecedenceProblems([
				door('labels', { prefix: '/a/' }),
				door('api', { prefix: '/b/' }, ['labels']),
			]),
		).toEqual(['api declares yieldsTo labels, which is not an earlier door it overlaps']);
		expect(
			edgePrecedenceProblems([
				door('labels', { prefix: '/a/' }, ['api']),
				door('api', { prefix: '/a/' }, ['labels']),
			]),
		).toEqual(['labels declares yieldsTo api, which is not an earlier door it overlaps']);
		// an exact path under a prefix overlaps; different methods never do
		expect(
			edgePrecedenceProblems([
				door('labels', { prefix: '/a/' }),
				door('api', { exact: new Set(['/a/x']) }),
			]),
		).toHaveLength(1);
		expect(
			edgePrecedenceProblems([
				door('labels', { prefix: '/a/' }),
				{ ...door('api', { prefix: '/a/' }), methods: ['POST'] },
			]),
		).toEqual([]);
	});
});

/** Boot a child with an allowed origin and answer what the API's refusals carry. */
const CORS_PROBE = `
const { handleRequest, createRequestContext } = await import('./src/server.ts');
const origin = 'https://client.example.org';
const post = (body, headers = {}) => new Request('http://localhost/api/v1/json', {
	method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body });
const cases = {
	malformed: post('{not json'),
	structure: post('['.repeat(200) + ']'.repeat(200)),
	body_cap: post('{"dd_api":"dd_utils_api","action":"login","options":[' + '{},'.repeat(40000) + '{}]}'),
	preflight: new Request('http://localhost/api/v1/json', { method: 'OPTIONS',
		headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } }),
};
const out = {};
for (const [name, req] of Object.entries(cases)) {
	const res = await handleRequest(req, createRequestContext({}));
	const body = await res.clone().json().catch(() => null);
	out[name] = { code: body?.error?.code ?? null, status: res.status, allow: res.headers.get('Access-Control-Allow-Origin'),
		credentials: res.headers.get('Access-Control-Allow-Credentials'), vary: res.headers.get('Vary'),
		nosniff: res.headers.get('X-Content-Type-Options'), cache: res.headers.get('Cache-Control'),
		headers: Object.fromEntries(res.headers) };
	await res.body?.cancel();
}
console.log(JSON.stringify(out));
process.exit(0);
`;

/** What a probe child reports of one answer. */
interface Reported {
	status: number;
	headers: Record<string, string>;
}

/** The answer a child reported, as a Response the shape can be measured on. */
function answered(reported: Reported | undefined): Response {
	if (reported === undefined) throw new Error('the child reported no such answer');
	return new Response(null, { status: reported.status, headers: reported.headers });
}

describe('D. CORS on every response of the API doors (P3-4)', () => {
	test('the early refusals carry Access-Control-Allow-Origin for an allowed origin', () => {
		const child = Bun.spawnSync(['bun', '-e', CORS_PROBE], {
			cwd: ROOT,
			env: {
				...process.env,
				DEDALO_CORS_ALLOWED_ORIGINS: '["https://client.example.org"]',
			} as Record<string, string>,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const last = child.stdout.toString().trim().split('\n').pop() ?? '';
		expect(last.startsWith('{'), child.stderr.toString().slice(-2000)).toBe(true);
		const out = JSON.parse(last) as Record<
			string,
			{
				code: string | null;
				status: number;
				allow: string | null;
				credentials: string | null;
				vary: string | null;
				nosniff: string | null;
				cache: string | null;
				headers: Record<string, string>;
			}
		>;
		const codes: Record<string, string> = {
			malformed: 'request.malformed_body',
			structure: 'request.budget_exceeded',
			body_cap: 'request.body_too_large',
		};
		for (const [name, code] of Object.entries(codes)) {
			const answer = out[name];
			expect(answer?.code, `${name}: the refusal measured is the one named`).toBe(code);
			expect(answer?.status, name).toBeGreaterThanOrEqual(400);
			expect(answer?.allow, `${name}: a cross-origin client can read the typed failure`).toBe(
				'https://client.example.org',
			);
			expect(answer?.credentials, name).toBeNull();
			expect(answer?.vary ?? '', name).toMatch(/\bOrigin\b/i);
			expect(answer?.nosniff, name).toBe('nosniff');
			expect(answer?.cache, name).toMatch(/\bno-store\b/);
		}
		expect(out.preflight?.status).toBeLessThan(300);
		measureEdgeSuccess('api_preflight', answered(out.preflight));
		expect(out.preflight?.allow).toBe('https://client.example.org');
	}, 60000);
});

/** Boot a child as an ontology + code master and answer what one served file of each carries. */
const MASTER_PROBE = `
const { handleRequest, createRequestContext } = await import('./src/server.ts');
const out = {};
for (const [name, path] of Object.entries({
	ontology_io: '/dedalo/install/import/ontology/7.0/ontology.json',
	code_release: '/dedalo/install/code/7.0.1/7.0.1.zip',
})) {
	const res = await handleRequest(new Request('http://localhost' + path), createRequestContext({}));
	out[name] = { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
}
console.log(JSON.stringify(out));
process.exit(0);
`;

describe('E. the master doors, served', () => {
	const files = scratchDir('edge_master');
	afterAll(() => removeScratchDir(files));

	test('an ontology file and a release archive leave with the header set and no-store', () => {
		const planted = {
			ontology: join(files, 'io', '7.0', 'ontology.json'),
			release: join(files, 'code', '7', '7.0', '7.0.1.zip'),
		};
		for (const path of Object.values(planted)) mkdirSync(dirname(path), { recursive: true });
		writeFileSync(planted.ontology, '{"active_ontologies":[]}');
		writeFileSync(planted.release, 'PK-not-a-real-zip');
		const child = Bun.spawnSync([process.execPath, '-e', MASTER_PROBE], {
			cwd: ROOT,
			env: {
				...process.env,
				IS_AN_ONTOLOGY_SERVER: 'true',
				ONTOLOGY_DATA_IO_DIR: join(files, 'io'),
				IS_A_CODE_SERVER: 'true',
				DEDALO_CODE_FILES_DIR: join(files, 'code'),
			} as Record<string, string>,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const last = child.stdout.toString().trim().split('\n').pop() ?? '';
		expect(last.startsWith('{'), child.stderr.toString().slice(-2000)).toBe(true);
		const out = JSON.parse(last) as Record<string, Reported & { body: string }>;
		// FLOOR: the planted bytes are what was served.
		expect(out.ontology_io?.body).toBe('{"active_ontologies":[]}');
		expect(out.code_release?.body).toBe('PK-not-a-real-zip');
		measureEdgeSuccess('ontology_io', answered(out.ontology_io));
		measureEdgeSuccess('code_release', answered(out.code_release));
	}, 60_000);
});
