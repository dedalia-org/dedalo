/**
 * gzip for the responses where it actually pays: JSON and text bodies of at least 1 KB.
 *
 * This is the OUTERMOST layer of the middleware chain (see src/app.ts), so it sees the
 * final bytes of every response — after the inner http-cache layer has already hashed the
 * uncompressed body into an ETag. Compressing out here is precisely why that ETag must be
 * a WEAK validator: the gzip and identity variants of one resource are byte-different but
 * semantically identical, which is what `W/"…"` means. Shared caches are told to keep the
 * two variants apart with `Vary: Accept-Encoding`.
 *
 * Sizing the body requires materializing it (`arrayBuffer()`), so a response this layer
 * compresses is fully buffered before a single byte goes out. That is acceptable for a JSON
 * body, whose size the request budget bounds where its rows are read (RCX-118) — and FATAL
 * for a stream that does not end: `text/event-stream` matched the `text/` test, and an MCP
 * GET's standalone SSE stream (open until the client leaves) left the handler awaiting
 * `arrayBuffer()` forever, never returning a Response (RCX-117). An event stream is never
 * compressed or buffered here: it is passed through as the stream it is.
 */

import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { TimeoutError } from '../errors';
import { remainingRequestMs, untilRequestDeadline } from '../security/request-deadline';
import { appendVary } from './vary';

const gzipAsync = promisify(gzip);

// Under a kilobyte, gzip spends CPU and a header to save little or nothing.
const MIN_SIZE = 1024;

/**
 * Only text-shaped payloads are worth compressing; anything else (images, the docs assets)
 * is either already compressed or would not shrink. A `text/event-stream` is text-shaped
 * and NEVER buffered: it may not end (see the header).
 */
function isBufferable(contentType: string): boolean {
  if (contentType.includes('text/event-stream')) return false;
  return contentType.includes('application/json') || contentType.includes('text/');
}

export function withCompression(
  handler: (req: Request) => Promise<Response>,
  compress: (data: Uint8Array) => Promise<Uint8Array> = async (data) =>
    new Uint8Array(await gzipAsync(data)),
): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const res = await handler(req);

    const acceptEncoding = req.headers.get('accept-encoding') || '';
    const contentType = res.headers.get('content-type') || '';

    // 204/304 have no body by definition; precompressed assets stay as-is (SEC7-045/047).
    if (res.status === 204 || res.status === 304 || res.headers.has('content-encoding')) {
      return res;
    }

    if (!isBufferable(contentType)) {
      return res;
    }

    const body = await res.arrayBuffer();

    if (body.byteLength < MIN_SIZE) {
      return new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }

    // Compression is negotiated, never assumed: a client that does not advertise gzip
    // (plain curl, say) gets the identity bytes back below.
    if (acceptEncoding.includes('gzip')) {
      const remaining = remainingRequestMs();
      if (remaining !== null && remaining <= 0) {
        throw new TimeoutError('Request timed out before compressing response');
      }
      const compressed = await untilRequestDeadline(
        compress(new Uint8Array(body)),
        () => {
          throw new TimeoutError('Request timed out while compressing response');
        },
      );
      const headers = new Headers(res.headers);
      headers.set('Content-Encoding', 'gzip');
      // Append, never set: the inner http-cache layer may already name X-API-Key (RCD-29).
      appendVary(headers, 'Accept-Encoding');
      return new Response(compressed, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }

    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}
