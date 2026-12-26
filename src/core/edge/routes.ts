/**
 * THE EDGE ROUTE TABLE — every HTTP door the engine answers, in precedence order
 * (plan Q4.1, register P2-2 / P3-4; 2026-12-20).
 *
 * `handleRequest` (src/server.ts) used to be one if-chain of ~22 branches, each
 * building its own Response: which headers a response carried, whether a refusal could
 * be cached, and whether a browser could read an API failure cross-origin depended on
 * which branch answered — and its precedence lived in "MUST run before" comments. Now:
 *
 *  - THIS TABLE declares each door: its methods, its URL match (exact paths or a
 *    prefix), its CACHE CLASS, whether it speaks CORS, whether its handler may DECLINE
 *    (answer null, so the next matching door is asked), and which earlier doors it
 *    knowingly yields to where their URL spaces overlap (`yieldsTo`);
 *  - server.ts binds one handler per id (`EDGE_HANDLERS`, typed complete over the ids);
 *  - EVERY response, success or refusal, leaves through `finalizeEdgeResponse`
 *    (core/edge/finalize.ts): the engine header set where absent (a stricter media/tile
 *    CSP wins), the route's cache class, CORS.
 *
 * Gates: test/unit/edge_routes_native.test.ts — every door, success and refusal, through
 * `handleRequest`, carries the header set and its cache class; the declared overlaps
 * (`yieldsTo`) EQUAL the computed ones, both ways, and point only backwards.
 *
 * Data only: no handler, no request state. Path sets that belong to one subsystem stay
 * there and are imported; the engine's own API paths live here.
 */

import { config } from '../../config/config.ts';
import { LABELS_PATHS } from '../api/labels_resource.ts';
import { HIERARCHY_EXPORT_URL_PREFIX } from '../area_maintenance/widgets/export_hierarchy.ts';
import { CLIENT_LIB_URL_PREFIX } from '../client_libs/serving.ts';
import { SEED_BUILD_URL_PREFIX } from '../install/seed_build_download.ts';
import { STAGED_URL_PREFIX } from '../media/ingest/staged_files.ts';
import { AI_MODEL_URL_PREFIX } from '../model_store/model_store.ts';
import { CODE_RELEASE_URL_PREFIX } from '../update/code_serving.ts';
import { EDGE_HTTP_READ_DOORS, type EdgeReadDoor } from './read_doors.ts';

/**
 * How a door's responses may be cached (applied by finalizeEdgeResponse):
 *  - `no-store`: never — authenticated or per-caller payloads. Forced: a handler value
 *    without `no-store` is replaced.
 *  - `revalidate`: re-synced static files — `no-cache` (cheap 304s) unless the handler
 *    chose a stricter or longer-lived value of its own (fonts, images).
 *  - `handler`: the handler owns the policy (tiles, labels, libs, release archives);
 *    when it set none, `no-store` (fail closed).
 * A REFUSAL (status ≥ 400) is `no-store` on every door, whatever its class.
 */
export type EdgeCacheClass = 'no-store' | 'revalidate' | 'handler';

/** Which URLs a door answers: a set of exact paths, or every path under a prefix. */
type EdgeMatch = { readonly exact: ReadonlySet<string> } | { readonly prefix: string };

/** A door that returns no record data, and why that is so. */
interface NoReadDoor {
	readonly none: string;
}

export interface EdgeRoute {
	readonly id: EdgeRouteId;
	/** HTTP methods, or `'*'` for every method. */
	readonly methods: readonly string[] | '*';
	readonly match: EdgeMatch;
	readonly cache: EdgeCacheClass;
	/** The API's CORS headers (core/security/cors.ts) on every response of this door. */
	readonly cors: boolean;
	/** The handler may answer null — "not mine after all" — and the next door is asked. */
	readonly declines: boolean;
	/**
	 * The EARLIER doors whose URL space overlaps this one's and which win there. Declared,
	 * never inferred: the gate computes the overlaps and requires this list to equal them.
	 */
	readonly yieldsTo: readonly EdgeRouteId[];
	/** One sentence: what the door serves (the gate's failure messages name it). */
	readonly what: string;
	/**
	 * Does this door return record data? Its classification entry (`core/security/read_door.ts`),
	 * or the reason it needs none. MANDATORY: a door whose author forgot it would ship with
	 * component values readable outside the caller's grant and no gate red (RDA-1757, RCX-133).
	 */
	readonly readDoor: EdgeReadDoor | NoReadDoor;
}

const EDGE_ROUTE_IDS = [
	'health',
	'counters',
	'dev_media',
	'tool_assets',
	'raw_view',
	'environment_view',
	'map_tile',
	'labels',
	'text_area_tag',
	'hierarchy_export',
	'seed_build',
	'ontology_io',
	'code_release',
	'client_lib',
	'ai_model',
	'entry_redirect',
	'staged_upload',
	'tool_http',
	'client_asset',
	'api_preflight',
	'api_upload',
	'api',
] as const;

export type EdgeRouteId = (typeof EDGE_ROUTE_IDS)[number];

/** The API endpoint: the direct path and the copied client's relative paths. */
const API_PATHS: ReadonlySet<string> = new Set([
	'/api/v1/json',
	'/dedalo/core/api/v1/json',
	'/dedalo/core/api/v1/json/',
]);

/** The raw record data view — a hard-locked GET (admin tool; core/api/raw_view.ts). */
const RAW_VIEW_PATHS: ReadonlySet<string> = new Set(['/api/v1/raw', '/dedalo/core/api/v1/raw']);

/** The environment diagnostic view — session-gated GET (core/api/environment_view.ts). */
const ENVIRONMENT_VIEW_PATHS: ReadonlySet<string> = new Set([
	'/api/v1/environment',
	'/dedalo/core/api/v1/environment',
]);

/**
 * The map tile proxy — session-gated GET relaying ONE tile of a NAMED source. The
 * client-relative path only. A READ DOOR (carried in `readDoor` below from
 * core/edge/read_doors.ts; security/read_door.ts classifies it). Gates: core/api/map_tile.ts.
 */
const MAP_TILE_PATH = '/dedalo/core/api/v1/map_tile';

/** The admin counters endpoint (S2-37; gates in core/api/counters.ts). */
const COUNTERS_PATHS: ReadonlySet<string> = new Set([
	'/api/v1/counters',
	'/dedalo/core/api/v1/counters',
]);

/**
 * Entry-point redirects to the application page: the client tree has NO index.html
 * above core/page/. 302, not 301 — a permanent redirect pins the mount point of an
 * install that may later move. Matches `location = /` in deploy/nginx.conf.
 */
const ENTRY_REDIRECT_PATHS: ReadonlySet<string> = new Set([
	'/',
	'/dedalo',
	'/dedalo/',
	'/dedalo/core',
	'/dedalo/core/',
]);

/** The dev media fallback's prefix (production media is served by the web server). */
export const MEDIA_URL_PREFIX = `/dedalo/${config.mediaDir}/`;

const GET = ['GET'] as const;

/**
 * THE TABLE, in precedence order: the first matching door that answers wins. `as const`
 * keeps each door's `declines` a literal, so server.ts's handler map is TYPED by it: a
 * door that does not declare `declines` has a handler that cannot answer null.
 */
const EDGE_TABLE = [
	{
		id: 'health',
		methods: '*',
		match: { exact: new Set(['/health']) },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'liveness + DB reachability probe for the proxy / supervisor',
		readDoor: { none: 'liveness and boot facts, no record' },
	},
	{
		id: 'counters',
		methods: GET,
		match: { exact: COUNTERS_PATHS },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'operational counters, global-admin only',
		readDoor: { none: 'process counters, global-admin only, no record' },
	},
	{
		id: 'dev_media',
		methods: GET,
		match: { prefix: MEDIA_URL_PREFIX },
		cache: 'no-store',
		cors: false,
		// Declines when the fallback is off (protection mode / MEDIA_DEV_ROUTE_ENABLED).
		declines: true,
		yieldsTo: [],
		what: 'the development media fallback, session-gated',
		readDoor: {
			none: 'media BYTES by path, never a component value: the development fallback (session-gated, dev listener only; MEDIA-04 states it applies no record access control)',
		},
	},
	{
		id: 'tool_assets',
		methods: GET,
		match: { prefix: '/dedalo/tools/' },
		cache: 'revalidate',
		cors: false,
		declines: true,
		yieldsTo: [],
		what: "a tool package's static assets",
		readDoor: { none: 'static files of a tool package' },
	},
	{
		id: 'raw_view',
		methods: GET,
		match: { exact: RAW_VIEW_PATHS },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'the raw record data view (admin)',
		readDoor: EDGE_HTTP_READ_DOORS.raw_view,
	},
	{
		id: 'environment_view',
		methods: GET,
		match: { exact: ENVIRONMENT_VIEW_PATHS },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'the environment diagnostic view (developer)',
		readDoor: { none: 'the server environment, developer only, no record' },
	},
	{
		id: 'map_tile',
		methods: GET,
		match: { exact: new Set([MAP_TILE_PATH]) },
		cache: 'handler',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'the map tile proxy (one tile of a named source)',
		readDoor: EDGE_HTTP_READ_DOORS.map_tile,
	},
	{
		id: 'labels',
		methods: ['GET', 'HEAD'],
		match: { exact: LABELS_PATHS },
		cache: 'handler',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'the UI label catalog (versioned, immutable per version)',
		readDoor: { none: 'the UI label catalog, no record' },
	},
	{
		id: 'text_area_tag',
		methods: GET,
		// EXACT, as every proxy routes it (`location = …`); was any path ENDING in it, which
		// let /dedalo/lib/…/core/component_text_area/tag/ reach the tag factory in dev only.
		match: { exact: new Set(['/dedalo/core/component_text_area/tag/']) },
		cache: 'handler',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'the inline-tag image factory',
		// Classification key omits the trailing slash to match the existing READ_DOOR_POSTURE entry.
		readDoor: EDGE_HTTP_READ_DOORS.text_area_tag,
	},
	{
		id: 'hierarchy_export',
		methods: GET,
		match: { prefix: HIERARCHY_EXPORT_URL_PREFIX },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'hierarchy export downloads (admin session)',
		readDoor: {
			none: 'whole-thesaurus dumps already on disk, for a GLOBAL ADMIN re-judged on every request: a role every component grant admits, so there is no narrower grant to consult',
		},
	},
	{
		id: 'seed_build',
		methods: GET,
		match: { prefix: SEED_BUILD_URL_PREFIX },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'install-seed build downloads (maintenance session)',
		readDoor: { none: 'install seeds compiled from the repository, never from records' },
	},
	{
		id: 'ontology_io',
		methods: GET,
		match: { prefix: '/dedalo/install/import/ontology/' },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'ontology files an ontology master serves',
		readDoor: { none: 'ontology definitions a master publishes, no record of the installation' },
	},
	{
		id: 'code_release',
		methods: GET,
		match: { prefix: CODE_RELEASE_URL_PREFIX },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'release archives a code master serves',
		readDoor: { none: 'release archives, no record' },
	},
	{
		id: 'client_lib',
		methods: GET,
		match: { prefix: CLIENT_LIB_URL_PREFIX },
		cache: 'handler',
		cors: false,
		declines: true,
		yieldsTo: [],
		what: 'third-party browser libraries, through an allowlist',
		readDoor: { none: 'third-party library files through an allowlist' },
	},
	{
		id: 'ai_model',
		methods: GET,
		match: { prefix: AI_MODEL_URL_PREFIX },
		cache: 'handler',
		cors: false,
		declines: true,
		yieldsTo: [],
		what: 'the local AI model store (session-gated)',
		readDoor: { none: 'model weights, no record' },
	},
	{
		id: 'entry_redirect',
		methods: GET,
		match: { exact: ENTRY_REDIRECT_PATHS },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: 'the mount points, redirected to the application page',
		readDoor: { none: 'a redirect, no body' },
	},
	{
		id: 'staged_upload',
		methods: GET,
		match: { prefix: STAGED_URL_PREFIX },
		cache: 'no-store',
		cors: false,
		declines: false,
		yieldsTo: [],
		what: "a session's staged-upload previews, before the record is saved",
		readDoor: {
			none: "the caller's OWN staged files, addressed by the session's user, before any record holds them",
		},
	},
	{
		id: 'tool_http',
		methods: GET,
		match: { prefix: '/dedalo/' },
		cache: 'no-store',
		cors: false,
		// A tool's declared httpRoutes (core/tools — registered at boot); declines elsewhere.
		declines: true,
		yieldsTo: [
			'counters',
			'raw_view',
			'environment_view',
			'labels',
			'dev_media',
			'tool_assets',
			'map_tile',
			'text_area_tag',
			'hierarchy_export',
			'seed_build',
			'ontology_io',
			'code_release',
			'client_lib',
			'ai_model',
			'entry_redirect',
			'staged_upload',
		],
		what: "a tool's declared HTTP routes (e.g. an export tool's artifact downloads)",
		readDoor: {
			none: 'each tool route declares its own readPosture, and the tool loader refuses one without it',
		},
	},
	{
		id: 'client_asset',
		methods: GET,
		match: { prefix: '/dedalo/' },
		cache: 'revalidate',
		cors: false,
		declines: false,
		yieldsTo: [
			'counters',
			'raw_view',
			'environment_view',
			'labels',
			'dev_media',
			'tool_assets',
			'map_tile',
			'text_area_tag',
			'hierarchy_export',
			'seed_build',
			'ontology_io',
			'code_release',
			'client_lib',
			'ai_model',
			'entry_redirect',
			'staged_upload',
			'tool_http',
		],
		what: 'the copied client tree (development; production serves it from the web server)',
		readDoor: { none: 'the static client tree' },
	},
	{
		id: 'api_preflight',
		methods: ['OPTIONS'],
		match: { exact: API_PATHS },
		cache: 'no-store',
		cors: true,
		// Declines without an allowed Origin: the request then 404s like any unknown door.
		declines: true,
		yieldsTo: [],
		what: 'the CORS preflight of the API',
		readDoor: { none: 'CORS headers, no body' },
	},
	{
		id: 'api_upload',
		methods: ['POST'],
		match: { exact: API_PATHS },
		cache: 'no-store',
		cors: true,
		// Declines unless the body is multipart/form-data: the JSON API answers then.
		declines: true,
		yieldsTo: [],
		what: 'media upload chunks (the multipart branch of the API)',
		readDoor: {
			none: "a write: the staged file is the caller's own; the answer names it, no record",
		},
	},
	{
		id: 'api',
		methods: ['POST'],
		match: { exact: API_PATHS },
		cache: 'no-store',
		cors: true,
		declines: false,
		yieldsTo: ['api_upload'],
		what: 'the JSON API (RQO → dispatch)',
		readDoor: {
			none: 'every action behind it is classified in the dispatch registry (READ_DOOR_POSTURE)',
		},
	},
] as const satisfies readonly EdgeRoute[];

export const EDGE_ROUTES: readonly EdgeRoute[] = Object.freeze(EDGE_TABLE);

/** The doors whose handler may decline (answer null — the next matching door is asked). */
export type DecliningEdgeRouteId = Extract<(typeof EDGE_TABLE)[number], { declines: true }>['id'];

/** What a response's exit applies: its cache class and whether it speaks CORS. */
export type EdgePolicy = Pick<EdgeRoute, 'cache' | 'cors'>;

/** No door answered (one 404 shape for every miss — no existence leak), or the process-level catch-all. */
export const UNROUTED_POLICY: EdgePolicy = Object.freeze({ cache: 'no-store', cors: false });

/** Does `route` answer this method + path (before its handler may decline)? */
export function edgeRouteMatches(route: EdgeRoute, method: string, pathname: string): boolean {
	if (route.methods !== '*' && !route.methods.includes(method)) return false;
	return pathMatches(route.match, pathname);
}

function pathMatches(match: EdgeMatch, pathname: string): boolean {
	return 'exact' in match ? match.exact.has(pathname) : pathname.startsWith(match.prefix);
}

/** Can one request be matched by both doors? Methods intersect AND the URL spaces meet. */
function edgeRoutesOverlap(a: EdgeRoute, b: EdgeRoute): boolean {
	return methodsMeet(a.methods, b.methods) && matchesMeet(a.match, b.match);
}

function methodsMeet(a: EdgeRoute['methods'], b: EdgeRoute['methods']): boolean {
	if (a === '*' || b === '*') return true;
	return a.some((method) => b.includes(method));
}

/** A request URL both match clauses accept exists. Exact sets are probed member by member. */
function matchesMeet(a: EdgeMatch, b: EdgeMatch): boolean {
	if ('exact' in a) return [...a.exact].some((path) => pathMatches(b, path));
	if ('exact' in b) return [...b.exact].some((path) => pathMatches(a, path));
	return a.prefix.startsWith(b.prefix) || b.prefix.startsWith(a.prefix);
}

/**
 * What is wrong with a table's precedence, or [] — the gate's judge. Every overlap of an
 * earlier door with a later one must be DECLARED on the later one (`yieldsTo`), and every
 * declaration must name an EARLIER door it really overlaps: the comments that said "MUST
 * run before the generic handler" are now this equality, checked both ways.
 */
function edgePrecedenceProblems(routes: readonly EdgeRoute[]): string[] {
	const problems: string[] = [];
	routes.forEach((later, index) => {
		const earlier = routes.slice(0, index);
		const overlapping = new Set(
			earlier.filter((door) => edgeRoutesOverlap(door, later)).map((door) => door.id),
		);
		for (const id of overlapping) {
			if (!later.yieldsTo.includes(id))
				problems.push(`${later.id} overlaps the earlier ${id} but does not declare it in yieldsTo`);
		}
		for (const id of later.yieldsTo) {
			if (!overlapping.has(id))
				problems.push(
					`${later.id} declares yieldsTo ${id}, which is not an earlier door it overlaps`,
				);
		}
	});
	return problems;
}

/** Every HTTP read-door declaration carried by the edge route table. */
function edgeReadDoors(routes: readonly EdgeRoute[] = EDGE_ROUTES): readonly EdgeReadDoor[] {
	return routes.flatMap((route) => ('none' in route.readDoor ? [] : [route.readDoor]));
}

/**
 * The doors that state NO read-door decision, or give no reason of substance, or [] — the
 * gate's judge. The type already requires the field; this holds for a table built past it.
 */
function unclassifiedReadDoors(
	routes: readonly (Omit<EdgeRoute, 'readDoor'> & Partial<Pick<EdgeRoute, 'readDoor'>>)[],
): string[] {
	return routes
		.filter(({ readDoor }) => {
			if (readDoor === undefined) return true;
			return 'none' in readDoor && readDoor.none.trim().length < 10;
		})
		.map((route) => route.id);
}

export const __test = {
	EDGE_ROUTE_IDS,
	MAP_TILE_PATH,
	edgePrecedenceProblems,
	edgeReadDoors,
	unclassifiedReadDoors,
};
