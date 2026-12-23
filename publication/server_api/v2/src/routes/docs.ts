/**
 * The documentation surface: a landing page, two OpenAPI renderers (Swagger UI
 * and Scalar) and the spec itself.
 *
 * THE STRATEGY IS "OFFLINE". Every byte these pages load — the renderer JS, its
 * CSS, the logo, the spec — is served from THIS process: the JS/CSS out of the
 * installed node_modules packages, the logo inlined as a base64 data: URI, the
 * spec off disk. Not one CDN URL. A published Dédalo may sit on an isolated
 * network or behind a strict CSP, and docs that only render with internet
 * access are docs that do not render.
 *
 * That is why the asset plumbing below exists at all: `import.meta.resolve`
 * locates the installed package, and `/docs/swagger/…` + `/docs/scalar/…` re-
 * serve files out of it. Those two prefixes are matched in router.ts BEFORE the
 * route table (they are the only wildcard-tail paths in the API).
 *
 * PATH TRAVERSAL is the obvious hazard in "serve a file the URL names", and it
 * is closed in two places, independently:
 *   - `extractAssetFilename` reduces the URL tail to a single FLAT filename: any
 *     `..` or `/` is rejected outright, so nothing outside the package root is
 *     even expressible;
 *   - `serveAllowlistedAsset` re-checks `..` on the name it is handed, because its
 *     callers prepend their own known subdirectories.
 * Neither guard trusts the other, and the filename never reaches the filesystem
 * with a separator in it.
 *
 * Note these handlers RETURN error responses (plain JSON) rather than throwing
 * ApiErrors, so — unlike the data routes — they do not produce RFC 9457
 * problem+json. Documentation assets are not part of the data wire contract.
 */

import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { config } from '../config';
import { stripBasePath } from '../utils/base-path';
import { binary, html, json, yaml } from '../utils/response';

/**
 * NO THIRD PARTY, ENFORCED BY THE BROWSER. "Offline" above is about what the pages LINK; the
 * renderers are vendored bundles with network defaults of their own (measured 2026-11-30:
 * Swagger UI asked validator.swagger.io for a badge, handing it the site's spec URL; Scalar
 * loaded its fonts from fonts.scalar.com). Each known default is switched off in the page's
 * own config below, and this policy is the part that does not depend on knowing them: every
 * docs page is served with it, so a request, image, font, style, script or worker from any
 * origin but this one is refused by the browser — also the next default a package upgrade
 * brings. Inline script/style are the shell pages' own; 'unsafe-eval' is not granted.
 * Gate: tests/docs-no-third-party.test.ts.
 */
export const DOCS_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Every answer of the docs surface leaves through here: the three shell pages AND the vendored
 * packages' files, which include HTML of their own (swagger-ui-dist/index.html loads a spec
 * from petstore.swagger.io when opened).
 */
function underDocsPolicy(res: Response): Response {
  res.headers.set('Content-Security-Policy', DOCS_CONTENT_SECURITY_POLICY);
  res.headers.set('Referrer-Policy', 'no-referrer');
  return res;
}

/** A docs shell page: HTML under the no-third-party policy. */
function docsPage(content: string): Response {
  return underDocsPolicy(html(content));
}

/** Extension → Content-Type for the renderer bundles. Unknown types fall back to
 *  octet-stream: a served asset never guesses a type it cannot vouch for. */
function getMimeType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase();
  const mimeTypes: Record<string, string> = {
    js: 'application/javascript',
    css: 'text/css',
    html: 'text/html',
    png: 'image/png',
    svg: 'image/svg+xml',
    json: 'application/json',
    yaml: 'application/yaml',
    yml: 'application/yaml',
    ico: 'image/x-icon',
  };
  return mimeTypes[ext || ''] || 'application/octet-stream';
}

/**
 * Locate an installed package's ROOT directory on disk.
 *
 * There is no path to node_modules to hardcode — it depends on where the app is
 * installed and how the package manager hoisted it — so the entry point is
 * resolved instead and walked back: drop the entry FILE, and drop a trailing
 * `dist/` if the entry lives in one. The result is the package root, which is
 * what every caller below addresses files relative to (hence Scalar's explicit
 * `dist/…` prefixes). A missing package can only mean dependencies were never
 * installed, so say so.
 */
function getPackagePath(packageName: string): string {
  try {
    return packageRootOf(import.meta.resolve(packageName));
  } catch {
    throw new Error(`Package "${packageName}" not found. Run 'bun install' to install dependencies.`);
  }
}

/**
 * The package root of a resolved entry URL. A file URL is percent-encoded, a path is not: under
 * `/srv/Dédalo` the raw pathname names no file, and the docs pages were blank (RDA-826).
 * EXPORTED FOR THE TESTS.
 */
export function packageRootOf(entryUrl: string): string {
  const folder = dirname(fileURLToPath(entryUrl));
  return basename(folder) === 'dist' ? dirname(folder) : folder;
}

/**
 * Read one file out of an installed package and serve it.
 *
 * @param filename package-root-relative; callers may prepend a KNOWN
 *   subdirectory (e.g. `dist/browser/`), but no segment of it may come
 *   unfiltered from the URL.
 */
const gzipAsync = promisify(gzip);

/** Strict per-renderer static asset allowlists (SEC7-045). No source maps, LICENSE, package.json, or index.html. */
const SWAGGER_ALLOWED_ASSETS: ReadonlyMap<string, string> = new Map([
  ['swagger-ui.css', 'swagger-ui.css'],
  ['swagger-ui-bundle.js', 'swagger-ui-bundle.js'],
  ['swagger-ui-standalone-preset.js', 'swagger-ui-standalone-preset.js'],
]);

const SCALAR_ALLOWED_ASSETS: ReadonlyMap<string, string> = new Map([
  ['style.css', 'dist/style.css'],
  ['standalone.js', 'dist/browser/standalone.js'],
]);

interface CachedStaticAsset {
  readonly bytes: Uint8Array;
  readonly gzipBytes: Uint8Array;
  readonly etag: string;
  readonly mimeType: string;
}

const staticAssetCache = new Map<string, Promise<CachedStaticAsset>>();

function methodNotAllowedAssets(): Response {
  return new Response(JSON.stringify({ error: 'Method not allowed', status: 405 }), {
    status: 405,
    headers: { 'Content-Type': 'application/json', Allow: 'GET, HEAD' },
  });
}

function loadStaticAsset(packageName: string, relativePath: string, filename: string): Promise<CachedStaticAsset> {
  const key = `${packageName}:${relativePath}`;
  let cached = staticAssetCache.get(key);
  if (cached === undefined) {
    cached = (async () => {
      const packageRoot = getPackagePath(packageName);
      const filePath = join(packageRoot, relativePath);
      const buf = await readFile(filePath);
      const bytes = new Uint8Array(buf);
      const gzipBytes = new Uint8Array(await gzipAsync(bytes));
      const etag = `W/"${Bun.hash(bytes).toString(16)}"`;
      return { bytes, gzipBytes, etag, mimeType: getMimeType(filename) };
    })();
    cached.catch(() => {
      staticAssetCache.delete(key);
    });
    staticAssetCache.set(key, cached);
  }
  return cached;
}

async function serveAllowlistedAsset(
  req: Request,
  packageName: string,
  allowlist: ReadonlyMap<string, string>,
  filename: string,
): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return methodNotAllowedAssets();
  }
  if (filename.includes('..')) {
    return json({ error: 'Invalid asset path', status: 400 }, 400);
  }
  const relativePath = allowlist.get(filename);
  if (relativePath === undefined) {
    return json({ error: 'Asset not found', file: filename, status: 404 }, 404);
  }
  try {
    const asset = await loadStaticAsset(packageName, relativePath, filename);
    const headers: Record<string, string> = {
      'Content-Type': asset.mimeType,
      'Cache-Control': 'public, max-age=3600',
      ETag: asset.etag,
      Vary: 'Accept-Encoding',
    };
    const ifNoneMatch = req.headers.get('if-none-match');
    if (ifNoneMatch) {
      const norm = (t: string) => t.trim().replace(/^W\//, '');
      if (ifNoneMatch.trim() === '*' || ifNoneMatch.split(',').some(t => norm(t) === norm(asset.etag))) {
        return new Response(null, { status: 304, headers });
      }
    }
    const useGzip = (req.headers.get('accept-encoding') ?? '').includes('gzip');
    if (useGzip) headers['Content-Encoding'] = 'gzip';
    if (req.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    const body = useGzip ? asset.gzipBytes : asset.bytes;
    return new Response(body, { status: 200, headers });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return json({ error: 'Asset not found', file: filename, status: 404 }, 404);
    }
    return json({ error: 'Failed to load asset', file: filename, status: 500 }, 500);
  }
}

/**
 * URL tail → the ONE asset filename it may name.
 *
 * Strips the deployment's BASE_PATH (utils/base-path.ts, as the router) and the route prefix, then rejects anything
 * still containing `..` OR `/`. That leaves a flat filename with no directory
 * component at all: not "traversal is filtered out" but "a path is not
 * expressible in the first place". It reads the raw `url.pathname`, which is
 * never percent-decoded on this route — so an encoded separator stays encoded
 * all the way to the filesystem, where it is just a character in a name that
 * does not exist (a 404), never a directory step.
 *
 * Throws rather than returning a Response so callers cannot forget to handle it.
 */
function extractAssetFilename(pathname: string, prefix: string): string {
  let path = stripBasePath(pathname);
  if (path.startsWith(prefix)) {
    path = path.slice(prefix.length);
  }
  if (path.includes('..') || path.includes('/')) {
    throw new Error('Invalid asset path');
  }
  return path;
}

/**
 * `GET /docs` — the landing page that offers the two renderers.
 *
 * Self-contained by construction: the CSS is inline and the logo is read off
 * disk and embedded as a base64 data: URI, so the page needs no asset route of
 * its own and survives with no network. A missing/unreadable logo degrades to
 * no logo — documentation is still worth serving without its picture. Its links
 * are BASE_PATH-built (BASE_PATH + route path), like every self-link.
 */
export async function handleDocs(_req: Request): Promise<Response> {
  const basePath = config.BASE_PATH || '';

  let logoBase64 = '';
  try {
    // NOTE: the directory really is spelled "asests" on disk.
    const logoPath = join(import.meta.dir, 'asests', 'dd_coding.png');
    if (existsSync(logoPath)) {
      logoBase64 = readFileSync(logoPath).toString('base64');
    }
  } catch (e) {
    console.error('Failed to load logo image', e);
  }

  const logoContent = logoBase64
    ? `<img src="data:image/png;base64,${logoBase64}" alt="Dédalo Coding" style="width: 100%; height: 100%; object-fit: contain; filter: drop-shadow(0 0 15px rgba(247, 138, 28, 0.3));" />`
    : '';

  return docsPage(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Dédalo API v2 - Documentation</title>
  <style>
    :root {
      --bg: #050505;
      --surface: rgba(255, 255, 255, 0.03);
      --surface-hover: rgba(255, 255, 255, 0.08);
      --border: rgba(255, 255, 255, 0.1);
      --border-hover: rgba(247, 138, 28, 0.5);
      --text: #e2e8f0;
      --text-muted: #94a3b8;
      --orange: #F78A1C;
      --purple: #bc13fe;
    }
    
    * { margin: 0; padding: 0; box-sizing: border-box; }
    
    body {
      font-family: 'Inter', system-ui, -apple-system, sans-serif;
      background-color: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2rem;
      background-image: 
        linear-gradient(rgba(247, 138, 28, 0.03) 1px, transparent 1px),
        linear-gradient(90deg, rgba(247, 138, 28, 0.03) 1px, transparent 1px);
      background-size: 30px 30px;
      background-position: center center;
    }

    /* Cyber scanline effect */
    body::before {
      content: " ";
      display: block;
      position: absolute;
      top: 0;
      left: 0;
      bottom: 0;
      right: 0;
      background: linear-gradient(rgba(18, 16, 16, 0) 50%, rgba(0, 0, 0, 0.25) 50%), linear-gradient(90deg, rgba(255, 0, 0, 0.06), rgba(0, 255, 0, 0.02), rgba(0, 0, 255, 0.06));
      z-index: 2;
      background-size: 100% 2px, 3px 100%;
      pointer-events: none;
    }

    .container {
      max-width: 900px;
      width: 100%;
      position: relative;
      z-index: 10;
      display: flex;
      flex-direction: column;
      gap: 3rem;
    }

    .header {
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 1rem;
      animation: fadeIn 1s ease-out;
    }

    .logo-container {
      width: 240px;
      height: 160px;
      margin-bottom: 1rem;
      position: relative;
    }

    /* Subtle glow behind the logo */
    .logo-container::after {
      content: '';
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      width: 80%;
      height: 80%;
      background: var(--orange);
      filter: blur(50px);
      opacity: 0.15;
      border-radius: 50%;
      z-index: -1;
    }

    .title {
      font-size: 2.5rem;
      font-weight: 800;
      letter-spacing: 0.15em;;
      color: #F78A1C;
      //text-shadow: 0 0 5px rgba(247, 138, 28, 0.5), 0 0 15px rgba(247, 138, 28, 0.3);
      margin-bottom: 0.5rem;
    }

    .subtitle {
      color: var(--text-muted);
      font-size: 1.1rem;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    .cursor {
      display: inline-block;
      width: 10px;
      height: 1.2em;
      background-color: var(--orange);
      vertical-align: middle;
      margin-left: 5px;
      animation: blink 1s step-end infinite;
      box-shadow: 0 0 10px var(--orange);
    }

    .options {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 1.5rem;
    }

    .option {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 2rem;
      text-decoration: none;
      color: var(--text);
      transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
      position: relative;
      overflow: hidden;
      backdrop-filter: blur(10px);
    }

    .option::before {
      content: '';
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: linear-gradient(45deg, transparent, rgba(255,255,255,0.05), transparent);
      transform: translateX(-100%);
      transition: transform 0.6s;
    }

    .option:hover {
      transform: translateY(-5px);
      border-color: var(--border-hover);
      background: var(--surface-hover);
      box-shadow: 0 10px 30px -10px rgba(247, 138, 28, 0.2);
    }

    .option:hover::before {
      transform: translateX(100%);
    }

    .option-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 1rem;
    }

    .option-title {
      font-size: 1.4rem;
      font-weight: 600;
      color: #fff;
    }

    .option-icon {
      font-size: 1.2rem;
      font-weight: 800;
      color: var(--orange);
    }

    .option-desc {
      font-size: 0.95rem;
      color: var(--text-muted);
      line-height: 1.6;
    }

    .tag {
      display: inline-block;
      padding: 0.25rem 0.75rem;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      margin-top: 1.5rem;
    }

    .tag-swagger {
      background: rgba(133, 234, 45, 0.1);
      color: #85ea2d;
      border: 1px solid rgba(133, 234, 45, 0.2);
    }

    .tag-scalar {
      background: rgba(229, 62, 62, 0.1);
      color: #fc8181;
      border: 1px solid rgba(229, 62, 62, 0.2);
    }

    @keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0; } }
    @keyframes fadeIn { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
    
    @media (max-width: 600px) {
      .options { grid-template-columns: 1fr; }
      .title { font-size: 2rem; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="logo-container">
        ${logoContent}
      </div>
      <div class="title">Dédalo API v2</div>
      <div class="subtitle">> GET /publication/server_api/v2<span class="cursor"></span></div>
    </div>
    
    <div class="options">
      <a href="${basePath}/docs/swagger" class="option">
        <div class="option-header">
          <div class="option-title">Swagger UI</div>
          <div class="option-icon">[ 1 ]</div>
        </div>
        <div class="option-desc">Industry standard OpenAPI documentation with interactive testing capabilities and comprehensive model schemas.</div>
        <div class="tag tag-swagger">Interactive Mode</div>
      </a>
      
      <a href="${basePath}/docs/scalar" class="option">
        <div class="option-header">
          <div class="option-title">Scalar</div>
          <div class="option-icon">[ 2 ]</div>
        </div>
        <div class="option-desc">Modern, fast API reference with a beautiful developer-centric design and excellent code snippet generation.</div>
        <div class="tag tag-scalar">High Performance</div>
      </a>
    </div>
  </div>
</body>
</html>`);
}

/**
 * `GET /docs/swagger` — the Swagger UI shell page.
 *
 * The page is a stub: it loads the bundle from `/docs/swagger/…` (this server,
 * not a CDN) and points it at `/openapi.yaml` (this server too). The spec is
 * fetched by the BROWSER, so every URL in here must be one the browser can
 * reach — i.e. prefixed with the path the API is actually mounted at.
 */
export async function handleSwaggerUI(_req: Request): Promise<Response> {
  // From BASE_PATH, as every self-link — NEVER from the request path: behind a proxy that
  // strips the mount prefix the request path no longer carries the prefix the browser needs,
  // and the page loaded with every asset and the spec at the site root (404, a blank page).
  const basePath = config.BASE_PATH || '';

  return docsPage(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Dédalo Publication API v2 - Swagger UI</title>
  <link rel="stylesheet" href="${basePath}/docs/swagger/swagger-ui.css">
  <style>
    body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
    .swagger-ui .topbar { background-color: #1a1a1a; }
    .swagger-ui .topbar .download-url-wrapper .select-label { color: #fff; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="${basePath}/docs/swagger/swagger-ui-bundle.js"></script>
  <script src="${basePath}/docs/swagger/swagger-ui-standalone-preset.js"></script>
  <script>
    window.onload = function() {
      const ui = SwaggerUIBundle({
        url: '${basePath}/openapi.yaml',
        dom_id: '#swagger-ui',
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        plugins: [SwaggerUIBundle.plugins.DownloadUrl],
        layout: "StandaloneLayout",
        deepLinking: true,
        // null = no validator badge: the default asks validator.swagger.io, with this site's spec URL
        validatorUrl: null,
        showExtensions: true,
        showCommonExtensions: true
      });
      window.ui = ui;
    };
  </script>
</body>
</html>`);
}

/**
 * `GET /docs/scalar` — the Scalar shell page.
 *
 * Same offline shape as Swagger's. The inline `try/catch` is not decoration:
 * when node_modules is not installed the asset routes 404, `Scalar` is simply
 * never defined, and the page would otherwise render as a silent blank — so it
 * detects the missing global and tells the reader to run `bun install`.
 */
export async function handleScalarUI(_req: Request): Promise<Response> {
  const basePath = config.BASE_PATH || '';

  return docsPage(`<!DOCTYPE html>
<html>
<head>
  <title>Dédalo API v2 - Scalar</title>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${basePath}/docs/scalar/style.css">
  <style>
    body { margin: 0; padding: 0; }
    .error { padding: 2rem; background: #fee; color: #c33; font-family: monospace; border: 2px solid #c33; margin: 2rem; }
  </style>
</head>
<body>
  <div id="scalar-app"></div>
  <div id="error-container"></div>
  <script src="${basePath}/docs/scalar/standalone.js"></script>
  <script>
    try {
      if (typeof Scalar !== 'undefined' && Scalar.createApiReference) {
        // Every default of the bundle that reaches (or links the reader to) a server of Scalar's is off:
        // its hosted fonts, telemetry, the AI agent and MCP panels, the share/deploy developer tools and
        // the "open in client.scalar.com" button, which carries this site's spec URL.
        Scalar.createApiReference('#scalar-app', {
          url: '${basePath}/openapi.yaml',
          withDefaultFonts: false,
          telemetry: false,
          agent: { disabled: true },
          mcp: { disabled: true },
          showDeveloperTools: 'never',
          hideClientButton: true
        });
      } else {
        throw new Error('Scalar library not loaded');
      }
    } catch (error) {
      document.getElementById('error-container').innerHTML =
        '<div class="error"><strong>Error loading Scalar:</strong><br>' +
        error.message + '<br><br><strong>Solution:</strong> Run <code>bun install</code> to install dependencies.</div>';
    }
  </script>
</body>
</html>`);
}

/**
 * `GET /docs/swagger/*` — Swagger UI's own bundle, out of `swagger-ui-dist`.
 *
 * The package ships its files AT its root, so the flat filename the URL names
 * maps straight onto the package root with nothing to prepend.
 */
export async function handleSwaggerAssets(req: Request): Promise<Response> {
  const url = new URL(req.url);
  try {
    const filename = extractAssetFilename(url.pathname, '/docs/swagger/');
    return underDocsPolicy(await serveAllowlistedAsset(req, 'swagger-ui-dist', SWAGGER_ALLOWED_ASSETS, filename));
  } catch {
    return json({ error: 'Invalid asset path', status: 400 }, 400);
  }
}

/**
 * `GET /docs/scalar/*` — Scalar's bundle, out of `@scalar/api-reference`.
 *
 * Unlike Swagger's, this package's published files live under `dist/`, and not
 * all in the same place: the stylesheet sits in `dist/`, the browser bundle in
 * `dist/browser/`. The two files the shell page actually loads are therefore
 * mapped by name; anything else is looked for in `dist/browser/`.
 *
 * Only the SERVER supplies those `dist…` prefixes — `extractAssetFilename` has
 * already guaranteed the client's half contains no separator, so composing them
 * cannot climb out of the package.
 */
export async function handleScalarAssets(req: Request): Promise<Response> {
  const url = new URL(req.url);
  try {
    const filename = extractAssetFilename(url.pathname, '/docs/scalar/');
    return underDocsPolicy(await serveAllowlistedAsset(req, '@scalar/api-reference', SCALAR_ALLOWED_ASSETS, filename));
  } catch {
    return json({ error: 'Invalid asset path', status: 400 }, 400);
  }
}

/**
 * `GET /openapi.yaml` — the spec both renderers (and any client codegen) read.
 *
 * Served from the source tree next to this module, not from node_modules: it is
 * OUR artifact. It is the machine-readable half of the wire contract, so it is
 * exposed as a first-class route rather than hidden behind /docs.
 */
export async function handleOpenApiSpec(_req: Request): Promise<Response> {
  let spec: string;
  try {
    const specPath = join(import.meta.dir, '..', 'docs', 'openapi.yaml');
    spec = readFileSync(specPath, 'utf-8');
  } catch {
    return json({ error: 'OpenAPI spec not found', status: 500 }, 500);
  }
  try {
    return yaml(withDeploymentServers(spec));
  } catch {
    return json({ error: 'OpenAPI spec has no servers block to place this deployment in', status: 500 }, 500);
  }
}

/** The spec file's `servers:` block: one entry, the default deployment. Matched exactly, once. */
const SERVERS_BLOCK = /^servers:\n {2}- url: [^\n]*\n {4}description: [^\n]*$/gm;

/**
 * The spec with `servers` naming THIS deployment's mount path (BASE_PATH, `/` when served
 * from the root) instead of the file's default: "Try it out" in both renderers, and any
 * client generated from the served spec, address the API where it actually is. The value
 * passes config.ts basePathSchema (unreserved URL characters only), so it is a plain YAML
 * scalar. A spec whose servers block changed shape throws: the replacement must never
 * silently leave the file's default in place.
 */
export function withDeploymentServers(spec: string, basePath: string = config.BASE_PATH): string {
  const found = spec.match(SERVERS_BLOCK) ?? [];
  if (found.length !== 1) throw new Error(`openapi.yaml: expected exactly one servers block, found ${found.length}`);
  return spec.replace(SERVERS_BLOCK, `servers:\n  - url: ${basePath || '/'}\n    description: This deployment (BASE_PATH)`);
}
