/**
 * `POST /batch` — run up to 20 read-only GETs in one round trip (the v2 replacement for
 * v1's `combi`).
 *
 * Each sub-query goes through `router.dispatch()`, the SAME route table the public HTTP
 * surface uses, but in-process: no socket, no second trip through auth or rate limiting
 * (the batch request itself already paid for those). That reuse is the whole design — a
 * batched route cannot drift from its standalone self, because it IS its standalone self.
 *
 * ISOLATION is the contract: one bad query must never cost its 19 siblings their results.
 * So the response is always 200 with one entry per query, each carrying the status the
 * equivalent standalone GET would have produced and either `data` or an RFC 9457
 * `problem`. `dispatch` already converts route errors into problem responses; the only
 * thing this file must catch is the pre-dispatch validation it does itself.
 */

import { config } from '../config';
import type { BatchResponse, BatchResult } from '../db/types';
import { TimeoutError, ValidationError } from '../errors';
import { handleError } from '../middleware/error-handler';
import { dispatchRouted } from '../router';
import { untilRequestDeadline } from '../security/request-deadline';
import type { BatchQuery, BatchRequest } from '../validators';

// Batch executes GET data routes only; meta/streaming endpoints are excluded.
//
// Each for its own reason, and the reasons are worth knowing:
//   /batch        — would RECURSE. A batch containing batches nests without bound, and 20
//                   queries of 20 queries is 400 for the price of one request.
//   /mcp          — is a STREAMING transport (POST, text/event-stream), not a JSON data
//                   route. Its body is a live stream; `res.json()` below has nothing to read.
//   /docs, /openapi.yaml, /health, /favicon.ico
//                 — are META, not data: HTML, YAML, a liveness probe, an icon. Nothing in
//                   them is a resource a client would want to correlate with a record set,
//                   and none of them return the `{data}` envelope a batch result implies.
//
// Prefix-matched (and case-insensitively) so that `/docs/swagger` is covered by `/docs`.
const FORBIDDEN_PREFIXES = ['/batch', '/mcp', '/docs', '/openapi.yaml', '/health', '/favicon.ico'];

/** The placeholder origin a sub-query path is resolved against (router.ts dispatch uses the same). */
const BATCH_ORIGIN = 'http://batch.internal';

/**
 * The pathname a sub-query is ROUTED to — validated, then handed to dispatch as is (RCY-351).
 *
 * The guard must judge the path dispatch will route, not the one the client wrote: URL parsing
 * removes dot segments ('/x/../health', '/./docs', '/%2e/openapi.yaml' are '/health', '/docs',
 * '/openapi.yaml'), so a check on the raw text let every meta route run inside a batch. ONE
 * parse here, and dispatchRouted routes its result AS IS (no second parse — RCZ-172):
 * validation and routing cannot disagree. A path
 * that does not stay on the origin ('//health', '/\\health' — protocol-relative, the host
 * becomes 'health') is not a route of this API at all and is refused the same way.
 */
function routedBatchPath(path: string): string {
  // `path` is the bare route; everything else belongs in `params`. Enforced rather than
  // merged because a query string in the path plus a `params` object gives two sources of
  // truth for the same parameter, with no defined winner.
  if (path.includes('?') || path.includes('#')) {
    throw new ValidationError(`Batch path must not contain a query string; use "params" instead: ${path}`);
  }
  // A path the URL parser rejects ('//[') is that query's 400, never a TypeError that fails
  // the whole batch with a 500 (review 2026-12-11).
  let url: URL;
  try {
    url = new URL(path, BATCH_ORIGIN);
  } catch {
    throw new ValidationError(`Batch path is not a valid route: ${path}`);
  }
  // A routed pathname that starts with '//' (left by dot-segment removal: '/.//x/health',
  // '/x/..//y/docs') names no route of this API either — and any later parse would read it as
  // protocol-relative (RCZ-172). Refused here; dispatchRouted never re-parses what passes.
  if (url.origin !== BATCH_ORIGIN || url.pathname.startsWith('//')) {
    throw new ValidationError(`Batch path must be a route of this API (origin-relative): ${path}`);
  }
  const routed = url.pathname;
  const normalized = routed.toLowerCase();
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      throw new ValidationError(`Endpoint not allowed in batch: ${path}`);
    }
  }
  return routed;
}

// Array values become REPEATED keys, not a comma-joined string — that is what lets the
// bracketed filter DSL survive the trip through JSON: {"filter[lang][in]": ["lg-eng",
// "lg-spa"]} has to arrive at the route exactly as the URL form would have delivered it.
// URLSearchParams also does the percent-encoding, so a filter's brackets are handled.
function buildQueryString(params: BatchQuery['params']): string {
  if (!params) return '';

  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) searchParams.append(key, String(item));
    } else {
      searchParams.append(key, String(value));
    }
  }

  const qs = searchParams.toString();
  return qs ? `?${qs}` : '';
}

/** A sub-query's inline 504 — the problem its standalone GET would answer past the deadline. */
const deadlineProblem = (routed: string): Response =>
  handleError(new TimeoutError(), new Request(new URL(routed, BATCH_ORIGIN).toString()));

/**
 * Queries run CONCURRENTLY (they are independent reads), while `Promise.all` still hands
 * results back in request order — so a client may correlate by index or by the echoed
 * `id`, and both are correct. Note the concurrency is per batch and unbounded: 20 queries
 * means up to 20 simultaneous connections from a single request. The result budget still
 * holds across them BEFORE any read: each probed read reserves what it will return
 * (security/request-budget reserveResult, RCY-272), so a sibling that would not fit is
 * refused without being sent.
 *
 * REQUEST STOPS ARE INLINE (RCY-277, WC-2026-12-11-publication-api-v2-batch-stops-inline): a
 * sub-query refused by the shared budget (413 response-too-large, 429 request-budget-exceeded)
 * or past the request deadline (504) is an inline result with that status and its problem,
 * like any other failed sub-query; the envelope stays 200 and the siblings keep their data.
 * The 504 is THIS function's (RCZ-185): each sub-query is raced against what is left of the
 * request deadline (security/request-deadline.ts untilRequestDeadline), and /batch is exempt from the response race
 * (middleware/timeout.ts) — that race used to fire first and answer an envelope 504 that
 * threw the siblings' data away.
 */
/** Maximum concurrent sub-queries executed per /batch request (SEC7-048). */
export function batchConcurrencyLimit(): number {
  return Math.max(1, Math.min(2, config.DB_POOL_MAX - 2));
}

export async function executeBatch(request: BatchRequest): Promise<BatchResponse> {
  const results = new Array<BatchResult>(request.queries.length);
  const concurrency = Math.min(batchConcurrencyLimit(), request.queries.length);
  let nextIndex = 0;
  let aborted = false;

  async function runOne(index: number): Promise<void> {
    const query = request.queries[index];
    try {
      const routed = routedBatchPath(query.path);

      // Raced against what is left of the request deadline (RCZ-185): past it, this
      // sub-query is an inline 504 and its siblings keep their data.
      const res = await untilRequestDeadline(
        dispatchRouted('GET', routed, buildQueryString(query.params)),
        () => deadlineProblem(routed),
      );
      const body = await res.json().catch(() => undefined);

      if (res.ok) {
        results[index] = { id: query.id, status: res.status, data: body };
      } else {
        results[index] = { id: query.id, status: res.status, problem: body };
      }
    } catch (error) {
      if (error instanceof ValidationError) {
        results[index] = {
          id: query.id,
          status: error.status,
          problem: {
            ...error.extensions,
            type: error.type,
            title: error.title,
            status: error.status,
            detail: error.detail,
          },
        };
      } else {
        aborted = true;
        throw error;
      }
    }
  }

  async function worker(): Promise<void> {
    while (true) {
      if (aborted) return;
      const index = nextIndex++;
      if (index >= request.queries.length) return;
      await runOne(index);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return { results };
}
