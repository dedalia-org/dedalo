/**
 * Static serving of third-party client libraries: GET /dedalo/lib/<id>/<subpath>.
 *
 * Fail-closed, and deliberately allowlist-first: the FIRST thing this does is look
 * `<id>` up in CLIENT_LIBS. A request path is never mapped into node_modules —
 * node_modules also holds the server's own dependencies, and a prefix-based
 * passthrough would publish the entire dependency tree (source, sourcemaps, and
 * whatever a transitive package happens to ship). An unregistered id is a 404
 * before any filesystem call.
 *
 * Then the usual confinement: the decoded subpath must name a FILE under the lib's
 * canonical root — the final file canonicalised too (libFileUnder) — and the
 * extension must be servable.
 * Response semantics (validators/304/Cache-Control/gzip) come from
 * staticAssetResponse, exactly as for the rest of the client tree.
 */

import { existsSync, realpathSync } from 'node:fs';
import { extname, relative, sep } from 'node:path';
import { staticAssetResponse } from '../api/static_asset.ts';
import { edgeFailureResponse } from '../edge/failure.ts';
import { DedaloError } from '../errors/index.ts';
import { resolveInside } from '../security/path_confinement.ts';
import { isDevMode, libRoot, registeredClientLib } from './registry.ts';

/** URL prefix every registered lib is served at. */
export const CLIENT_LIB_URL_PREFIX = '/dedalo/lib/';

/**
 * Servable extensions. A superset of the client tree's, because the pdf.js viewer
 * is a whole app: it loads locale files (.ftl/.properties), CMaps (.bcmap),
 * standard fonts (.pfb) and colour profiles (.icc) alongside the usual assets.
 * Anything not listed 404s — a lib needing a new type surfaces here, not silently.
 */
const SERVABLE_EXTENSIONS: ReadonlySet<string> = new Set([
	'.js',
	'.mjs',
	'.cjs',
	'.map',
	'.json',
	'.css',
	'.html',
	'.svg',
	'.png',
	'.jpg',
	'.jpeg',
	'.gif',
	'.webp',
	'.ico',
	'.woff',
	'.woff2',
	'.ttf',
	'.otf',
	'.eot',
	'.wasm',
	// pdf.js viewer payloads
	'.bcmap',
	'.ftl',
	'.properties',
	'.pfb',
	'.icc',
	'.pdf',
]);

/** 404 without leaking whether the target exists. */
function notFound(): Response {
	// Converter-made body (ERRORS_SPEC §4): this is a STATIC route, so it never
	// entered the dispatch chokepoint and has no correlation id to reuse — the
	// envelope gets a fresh one rather than a fake constant.
	return edgeFailureResponse(new DedaloError('resource.not_found'), crypto.randomUUID());
}

/**
 * Resolve `/dedalo/lib/<id>/<subpath>` to a confined absolute path, or null to
 * 404. Exported so the client_libs tripwire can assert the mapping without
 * standing a server up.
 */
export function resolveClientLibPath(id: string, subPath: string): string | null {
	return resolveClientLib(id, subPath)?.path ?? null;
}

/** A file of a library: the canonical path to open, and its NAME under the library root. */
interface ClientLibFile {
	path: string;
	name: string;
}

// SEC7-165: never serve PDF.js QuickJS scripting sandbox assets (vendor tree stays
// byte-identical). Both PDF.js rules judge the NAME of the file that will be opened, never
// the text of the request: `web/.%2Fviewer.html` opens web/viewer.html too (RDA-271).
// Case-insensitive, as the file system may be.
function isBlockedPdfjsAsset(id: string, name: string): boolean {
	return id === 'pdfjs' && /^(?:build\/pdf\.sandbox\.|web\/wasm\/quickjs-eval\.)/i.test(name);
}

/** The root of a library this server serves now, or null. */
function servedLibRoot(id: string): string | null {
	const lib = registeredClientLib(id);
	if (lib === null) return null; // ← the allowlist. Nothing else may be reached.
	return lib.devOnly === true && !isDevMode() ? null : libRoot(id);
}

function resolveClientLib(id: string, subPath: string): ClientLibFile | null {
	const root = servedLibRoot(id);
	const path = root === null ? null : libFileUnder(root, subPath);
	if (root === null || path === null) return null;
	const name = relative(realpathSync(root), path).replaceAll(sep, '/');
	return isBlockedPdfjsAsset(id, name) ? null : { path, name };
}

/** A servable extension, on the path as requested AND on the file actually opened. */
function servable(path: string): boolean {
	return SERVABLE_EXTENSIONS.has(extname(path).toLowerCase());
}

/**
 * The servable FILE `subPath` names under a lib root — or null. Judged by the one
 * confinement judge (core/security/path_confinement.ts) on the CANONICAL pair: a
 * package may legitimately be a symlink (bun links workspace/file: deps), so the
 * root is realpath'd; and the FILE is realpath'd too, so a symlink inside the
 * package that points out of it is refused (P2-3 — only the root used to be
 * canonicalised, so `<lib>/x.js -> /etc/…` was served). The answer is the canonical
 * path: the server opens exactly what was judged. Exported for the truth-table gate
 * (test/unit/path_confinement_native.test.ts), which plants that link in a scratch root.
 */
export function libFileUnder(root: string, subPath: string): string | null {
	const file = resolveInside(root, subPath, { realpath: true });
	if (file === null || !servable(subPath) || !servable(file) || !existsSync(file)) return null;
	return file;
}

/**
 * Serve a `/dedalo/lib/*` request, or return null when the pathname is not one
 * (the caller falls through to the generic client handler).
 */
function parseClientLibTarget(pathname: string): { id: string; subPath: string } | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		// swallow:probe malformed percent-encoded client lib URL returns null
		return null;
	}
	const rest = decoded.slice(CLIENT_LIB_URL_PREFIX.length);
	const segments = rest.split('/').filter((s) => s !== '');
	if (segments.length < 2) return null;
	// Scoped ids are not used — the registry id is always ONE segment, precisely so
	// that the allowlist lookup cannot be confused by a crafted multi-segment id.
	return { id: segments[0] as string, subPath: segments.slice(1).join('/') };
}

// SEC7-165: refuse direct top-level browser navigation to viewer.html (must be iframe-framed so parent enforces enableScripting:false/disablePreferences:true).
function isForbiddenPdfjsViewer(id: string, name: string, request: Request): boolean {
	if (id !== 'pdfjs' || name.toLowerCase() !== 'web/viewer.html') return false;
	const dest = request.headers.get('sec-fetch-dest');
	return dest !== null && dest !== 'iframe';
}

export async function serveClientLibRequest(
	pathname: string,
	request: Request,
): Promise<Response | null> {
	if (!pathname.startsWith(CLIENT_LIB_URL_PREFIX)) return null;
	const target = parseClientLibTarget(pathname);
	if (target === null) return notFound();
	const file = resolveClientLib(target.id, target.subPath);
	if (file === null) return notFound();
	if (isForbiddenPdfjsViewer(target.id, file.name, request)) {
		return new Response('Forbidden', {
			status: 403,
			headers: { 'Content-Type': 'text/plain; charset=utf-8' },
		});
	}
	return (await staticAssetResponse(file.path, request)) ?? notFound();
}
