import { restrictedTerms } from '../restricted/passages';

/**
 * Server-side processing time, reported as an `X-Response-Time` header — and ONLY there.
 *
 * It used to be merged into JSON success bodies as `meta.response_time_ms` too. That cost
 * the whole body twice more on every response: `res.text()`, `JSON.parse`, then
 * `JSON.stringify` again, only to add one number — for a `limit=1000` page of transcriptions,
 * hundreds of MB of extra copies (RCX-118). A header carries the same number for free, and
 * the body now passes through untouched: what the handler serialised is what the client
 * gets, streamed, never re-read here (WC-2026-11-30-publication-api-v2-timing-header).
 *
 * The value measures everything INSIDE this layer (routing, the database, the ETag), so it
 * still sits outside withHttpCache (see app.ts).
 *
 * NOT SENT WHILE RESTRICTED_TERMS IS SET: it would print, to a hundredth of a millisecond, what a
 * question about a hidden word cost (src/restricted).
 */
export function withTiming(handler: (req: Request) => Promise<Response>): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const start = performance.now();
    const res = await handler(req);
    if (restrictedTerms().length > 0) return res;
    const responseTimeMs = Math.round((performance.now() - start) * 100) / 100;

    const headers = new Headers(res.headers);
    headers.set('X-Response-Time', `${responseTimeMs}ms`);

    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };
}
