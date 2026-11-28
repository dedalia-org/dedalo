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
 *   - OUTBOUND: every self-link the API emits (routes/docs.ts: the docs pages, their assets, the
 *     spec URL, openapi `servers`; routes/discovery.ts: the index links) is config.BASE_PATH +
 *     route path. Never derived from the request path: behind a prefix-stripping proxy the
 *     request path has lost the very prefix the browser needs.
 */

import { config } from '../config';

/** The route path of a request path: BASE_PATH removed when the path carries it, else unchanged. */
export function stripBasePath(pathname: string, basePath: string = config.BASE_PATH): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
  return pathname;
}
