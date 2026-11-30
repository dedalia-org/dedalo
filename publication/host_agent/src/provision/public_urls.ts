/**
 * THE PUBLIC URLs OF A PUBLICATION HOST'S APIs — the ONE derivation (clarity plan P4).
 *
 * Two readers, one list:
 *   - `provision init`'s last screen fetches every one of them through the web server and says
 *     what each answered (init/final_screen.ts);
 *   - the work system's panel builds its documentation buttons from the same entries
 *     (src/core/area_maintenance/widgets/publication_api.ts).
 * So the address init proved is the address the panel opens. Gates:
 * tests/public_urls.test.ts (the list, and the asset names held to what the v2 documentation
 * pages really load) and test/unit/publication_api_docs_native.test.ts (panel ⇄ init).
 *
 * WHAT IS LISTED. For API v2: its health answer, the documentation page, both OpenAPI readers
 * (Swagger UI, Scalar) AND every file those two pages load — a documentation page that answers
 * 200 while its script answers 404 renders blank (measured, 2026-11-28) — and the OpenAPI
 * description. For API v1, when the host serves it: its documentation page AND one documented data
 * call, `<v1>/json/tables_info` — the address the v1 guide gives. Without its access code it answers
 * the JSON `"Error. Empty user code"`, which is enough: the answer proves the web server routes the
 * call into v1's JSON door (render/web_include.ts V1_JSON_ROUTE), and the access code — a secret —
 * is never put in an address nor printed. A last screen that fetched only the documentation page
 * said "all answer" while every v1 data call was a 404 (C6 campaign, 2026-11-30).
 *
 * PURE, ZERO-DEPENDENCY.
 */

/** What an entry must answer with to be right (public_probe.ts judges the Content-Type by it). */
export type PublicUrlKind = 'json' | 'html' | 'css' | 'script' | 'yaml';

export interface PublicUrl {
	/** Stable id (`v2.health`, `v2.docs`, `v1.docs`…): how the panel and the gates name an entry. */
	readonly id: string;
	readonly api: 'v2' | 'v1';
	/** What it is, in plain words (printed beside the address). */
	readonly what: string;
	/** The path under the site, as the web server routes it. */
	readonly path: string;
	/** `<origin><path>`. */
	readonly url: string;
	readonly kind: PublicUrlKind;
	/** The page that loads this file, by id — only on a file a page loads. */
	readonly loadedBy?: string;
}

/** Where a site serves its APIs (layout.ts SiteLayout: `v2ApiPath`, `v1.apiPath`); v1 null = not served. */
export interface PublicApiPaths {
	readonly v2: string;
	readonly v1: string | null;
}

interface Entry {
	readonly id: string;
	readonly what: string;
	readonly tail: string;
	readonly kind: PublicUrlKind;
	readonly loadedBy?: string;
}

/**
 * API v2's entries, as tails under its path. The file names are the ones
 * publication/server_api/v2/src/routes/docs.ts writes into its two reader pages; a test reads
 * that file and holds this table to it.
 */
export const V2_PUBLIC_ENTRIES: readonly Entry[] = Object.freeze([
	{ id: 'v2.health', what: 'API v2, its health answer', tail: '/health', kind: 'json' },
	{ id: 'v2.docs', what: 'API v2, the documentation page', tail: '/docs', kind: 'html' },
	{
		id: 'v2.openapi',
		what: 'API v2, the OpenAPI description',
		tail: '/openapi.yaml',
		kind: 'yaml',
	},
	{ id: 'v2.swagger', what: 'API v2, the Swagger UI page', tail: '/docs/swagger', kind: 'html' },
	{
		id: 'v2.swagger.css',
		what: 'Swagger UI, its style sheet',
		tail: '/docs/swagger/swagger-ui.css',
		kind: 'css',
		loadedBy: 'v2.swagger',
	},
	{
		id: 'v2.swagger.bundle',
		what: 'Swagger UI, its script',
		tail: '/docs/swagger/swagger-ui-bundle.js',
		kind: 'script',
		loadedBy: 'v2.swagger',
	},
	{
		id: 'v2.swagger.preset',
		what: 'Swagger UI, its second script',
		tail: '/docs/swagger/swagger-ui-standalone-preset.js',
		kind: 'script',
		loadedBy: 'v2.swagger',
	},
	{ id: 'v2.scalar', what: 'API v2, the Scalar page', tail: '/docs/scalar', kind: 'html' },
	{
		id: 'v2.scalar.css',
		what: 'Scalar, its style sheet',
		tail: '/docs/scalar/style.css',
		kind: 'css',
		loadedBy: 'v2.scalar',
	},
	{
		id: 'v2.scalar.standalone',
		what: 'Scalar, its script',
		tail: '/docs/scalar/standalone.js',
		kind: 'script',
		loadedBy: 'v2.scalar',
	},
] as const);

/**
 * API v1's entries: its documentation page (the directory the v1 release ships as `docu/ui/`) and
 * one documented data call, without the access code (see the header).
 */
export const V1_PUBLIC_ENTRIES: readonly Entry[] = Object.freeze([
	{ id: 'v1.docs', what: 'API v1, the documentation page', tail: '/docu/ui/', kind: 'html' },
	{
		id: 'v1.json',
		what: 'API v1, a data call (the list of tables; without the access code it answers "Empty user code")',
		tail: '/json/tables_info',
		kind: 'json',
	},
] as const);

/** The ids the panel's two documentation buttons open. */
export const DOCS_PAGE_ID = Object.freeze({ v2: 'v2.docs', v1: 'v1.docs' } as const);

function entriesOf(
	api: 'v2' | 'v1',
	origin: string,
	base: string,
	entries: readonly Entry[],
): PublicUrl[] {
	return entries.map((entry) =>
		Object.freeze({
			id: entry.id,
			api,
			what: entry.what,
			path: `${base}${entry.tail}`,
			url: `${origin}${base}${entry.tail}`,
			kind: entry.kind,
			...(entry.loadedBy === undefined ? {} : { loadedBy: entry.loadedBy }),
		}),
	);
}

/** Every public URL of a site's APIs at `origin` (`https://<domain>`, no trailing '/'), v2 first. */
export function publicApiUrls(origin: string, paths: PublicApiPaths): PublicUrl[] {
	return [
		...entriesOf('v2', origin, paths.v2, V2_PUBLIC_ENTRIES),
		...(paths.v1 === null ? [] : entriesOf('v1', origin, paths.v1, V1_PUBLIC_ENTRIES)),
	];
}

/** One entry's address by id, or null when the list holds none (v1 not served). */
export function publicUrlOf(urls: readonly PublicUrl[], id: string): string | null {
	return urls.find((entry) => entry.id === id)?.url ?? null;
}

/** The origin init probes and names: the site's own https address. */
export function siteOrigin(domain: string): string {
	return `https://${domain}`;
}
