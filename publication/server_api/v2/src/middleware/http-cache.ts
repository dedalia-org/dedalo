/**
 * Conditional GET for a public, read-only dataset: a weak ETag, a Cache-Control, and a 304
 * when the client sends the tag back in If-None-Match.
 *
 * LAYER ORDER IS THE WHOLE DESIGN. This is the innermost of the response-shaping middlewares
 * (src/app.ts), so it hashes the handler's own body — before compression re-encodes the bytes.
 * That outer layer legitimately changes the bytes of a resource that has not changed at all,
 * which is exactly the situation `W/"…"` (a WEAK validator) exists for. (Timing no longer
 * touches the body at all — it is a header since RCX-118.)
 *
 * `Bun.hash` is a fast non-cryptographic hash. That is all an ETag needs: it is a
 * change-detector, never a security control.
 *
 * Two endpoints are deliberately never cacheable: /health (its only value is being fresh — it
 * reports live pool connectivity and can answer 503) and the MCP endpoint (a streamed JSON-RPC
 * reply, not a resource with a representation).
 *
 * KEYED DEPLOYMENTS (API_KEYS set) ARE NOT PUBLIC. A shared cache treats `X-API-Key` as an
 * ordinary header, not as `Authorization`, so `public, max-age=N` let a CDN or proxy_cache hand
 * a keyed body to a keyless client for N seconds (RCD-29). With auth required the directive is
 * `private` (only the client's own cache may store it; ETag/304 keep working) and `Vary` also
 * names `X-API-Key`, so even a private cache never reuses one key's answer for another request.
 */

import { config, isAuthRequired } from '../config';
import { canonicalRoutePath } from '../utils/base-path';
import { appendVary } from './vary';

const CACHEABLE_TYPES = ['application/json', 'application/yaml', 'text/html'];

// The exclusions below are written against route paths, and the router matches after stripping
// the deployment prefix — so the comparison happens on the same stripped form (utils/base-path.ts).
function isCacheable(req: Request, res: Response): boolean {
  // Only a successful GET is a representation worth revalidating. Caching a 404, a 429 or a
  // 5xx would pin a transient failure into every proxy between here and the client.
  // HEAD answers with its GET's validators: that is what a client sends it for.
  if (!['GET', 'HEAD'].includes(req.method) || res.status !== 200) return false;

  const contentType = res.headers.get('content-type') || '';
  if (!CACHEABLE_TYPES.some(type => contentType.includes(type))) return false;

  try {
    const pathname = canonicalRoutePath(new URL(req.url).pathname);
    if (pathname === '/health') return false;
    if (config.MCP_ENABLED && pathname === canonicalRoutePath(config.MCP_PATH, '')) return false;
  } catch {
    return false;
  }

  return true;
}

/**
 * RFC 9110 weak comparison, which is the only comparison If-None-Match is allowed to use:
 * the `W/` prefix is insignificant on both sides, the header may carry a comma-separated list
 * of candidate tags, and `*` matches any existing representation.
 */
function etagMatches(ifNoneMatch: string, etag: string): boolean {
  const normalize = (tag: string) => tag.trim().replace(/^W\//, '');
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch.split(',').some(tag => normalize(tag) === normalize(etag));
}

/** `Cache-Control` for a cacheable 200: shared-cacheable only when the API is open. */
export function cacheControlFor(authRequired: boolean, maxAge: number): string {
  const scope = authRequired ? 'private' : 'public';
  if (maxAge > 0) return `${scope}, max-age=${maxAge}`;
  return authRequired ? 'private, no-cache' : 'no-cache';
}

export interface HttpCacheOptions {
  /** Whether the X-API-Key gate is armed. Defaults to the configured API_KEYS. */
  authRequired?: boolean;
}

export function withHttpCache(
  handler: (req: Request) => Promise<Response>,
  { authRequired = isAuthRequired }: HttpCacheOptions = {},
): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const res = await handler(req);

    if (!isCacheable(req, res)) return res;

    const body = await res.arrayBuffer();
    const etag = `W/"${Bun.hash(new Uint8Array(body)).toString(16)}"`;

    const headers = new Headers(res.headers);
    headers.set('ETag', etag);
    // `no-cache` does not mean "do not store": it means "store, but always revalidate". A
    // CACHE_MAX_AGE of 0 therefore keeps the ETag round trip alive (and its cheap 304s) while
    // guaranteeing the client never serves a published record without asking us first.
    headers.set('Cache-Control', cacheControlFor(authRequired, config.CACHE_MAX_AGE));
    // Set here as well as in the compression layer, so a body that never gets compressed
    // (under 1 KB, or an identity client) still tells shared caches to key on the encoding.
    appendVary(headers, 'Accept-Encoding');
    if (authRequired) appendVary(headers, 'X-API-Key');

    const ifNoneMatch = req.headers.get('if-none-match');
    if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
      // The headers were copied from a response that HAS a body; a 304 does not send one, so
      // it must not keep advertising that body's length.
      headers.delete('Content-Length');
      return new Response(null, { status: 304, headers });
    }

    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };
}
