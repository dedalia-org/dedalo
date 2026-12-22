/**
 * THE MOUNT PATH — the one place a request path is related to BASE_PATH.
 *
 * BASE_PATH is the public subpath the API is served under (config.ts). It has two jobs; the
 * inbound one lives here (router, http-cache, timeout and the docs asset routes all call it):
 *
 *   - INBOUND, `stripBasePath`: the route table is written in deployment-independent terms
 *     (`/databases`), so a request carrying the prefix has it peeled off before matching. A
 *     request WITHOUT it is routed as it is, which keeps both deployments working: a proxy that
 *     passes the path unchanged (the publication host's generated include) and direct access on
 *     the loopback port (`http://127.0.0.1:<PORT>/health`). The strip is segment-bounded: the
 *     prefix must be the whole path or be followed by `/`, so `/v2x` is never read as `x`.
 *   - OUTBOUND, `publicPath`: every self-link the API emits (routes/docs.ts: the docs pages,
 *     their assets, the spec URL, openapi `servers`; routes/discovery.ts: the index links;
 *     utils/links.ts: the pagination `Link`; middleware/error-handler.ts: the problem `instance`)
 *     is config.BASE_PATH + route path. Never the request path as received: behind a
 *     prefix-stripping proxy — the shipped Apache/nginx samples — it has lost the very prefix the
 *     browser needs (RCY-107: every rel=next pointed outside the API mount).
 */

import { config } from '../config';

/** The route path of a request path: BASE_PATH removed when the path carries it, else unchanged. */
export function stripBasePath(pathname: string, basePath: string = config.BASE_PATH): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
  return pathname;
}

/**
 * Canonical route path matching router.ts findRoute() segment collapsing (SEC7-177):
 * collapses duplicate and trailing slashes after stripping BASE_PATH.
 * `/health/` and `//health` -> `/health`, `/batch/` -> `/batch`, `/` -> `/`.
 */
export function canonicalRoutePath(pathname: string, basePath: string = config.BASE_PATH): string {
  const stripped = stripBasePath(pathname, basePath);
  const segments = stripped.split('/').filter(Boolean);
  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

/**
 * The public path of a request path: BASE_PATH + its route path, whether or not the request
 * still carried the prefix (a prefix-preserving proxy) — exactly one prefix either way.
 */
export function publicPath(pathname: string, basePath: string = config.BASE_PATH): string {
  return `${basePath}${stripBasePath(pathname, basePath)}`;
}
