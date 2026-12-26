/**
 * The wall-clock bound on a request: past REQUEST_TIMEOUT_MS the caller gets a 504 instead of
 * an open connection. Set REQUEST_TIMEOUT_MS=0 to disable it.
 *
 * A Promise.race only ABANDONS the loser, it cannot cancel it. So the same deadline is also
 * opened as a request scope (security/request-deadline.ts) that the DB layer reads before
 * every statement: each statement is sent with a MariaDB time limit no longer than what is
 * left of the request, and none is sent once the deadline has passed (db/pool.ts). The 504
 * and the end of the database work therefore coincide (RCD-26). The per-statement limit
 * DB_STATEMENT_TIMEOUT_MS applies under it.
 */

import { config } from '../config';
import { TimeoutError } from '../errors';
import { withRequestDeadline } from '../security/request-deadline';
import { canonicalRoutePath } from '../utils/base-path';

// The MCP endpoint is exempt from the RESPONSE race only: its reply is a `text/event-stream`,
// so a race would guillotine the stream rather than bound a hang. Its tool calls still run
// inside the same deadline scope, opened by mcp/server.ts (mcpDeadline, RCX-116), so their
// statements are bounded by what is left of REQUEST_TIMEOUT_MS — DB_STATEMENT_TIMEOUT_MS under it.
// The BASE_PATH strip mirrors the router's, since MCP_PATH is a route path.
function isStreamingPath(req: Request): boolean {
  if (!config.MCP_ENABLED) return false;
  try {
    const url = new URL(req.url);
    return canonicalRoutePath(url.pathname) === canonicalRoutePath(config.MCP_PATH, '');
  } catch {
    return false;
  }
}

/**
 * POST /batch is exempt from the RESPONSE race too (RCZ-185): its contract is a 200 envelope
 * whose sub-query past the deadline is an INLINE 504 next to its siblings' data
 * (WC-2026-12-11-publication-api-v2-batch-stops-inline). Both timers would be due at the same
 * instant, and the envelope's — armed first — always won, discarding the siblings. The batch
 * still runs inside the deadline scope: services/batch.service.ts races every sub-query
 * against it, and no statement is sent past it (db/pool.ts).
 */
function isBatchPath(req: Request): boolean {
  if (req.method !== 'POST') return false;
  try {
    return canonicalRoutePath(new URL(req.url).pathname) === '/batch';
  } catch {
    return false;
  }
}

/**
 * Open the request's deadline scope around the WHOLE chain (src/app.ts, RDA-423): the layers
 * outside the response race — the ETag, compression — read what is left of the same deadline.
 * raceWithTimeout's own scope keeps an open one, so the request has a single deadline.
 */
export function withDeadlineScope(handler: (req: Request) => Promise<Response>): (req: Request) => Promise<Response> {
  return req =>
    config.REQUEST_TIMEOUT_MS > 0
      ? withRequestDeadline(Date.now() + config.REQUEST_TIMEOUT_MS, () => handler(req))
      : handler(req);
}

/**
 * Run `run()` under the deadline. The rejection is a TimeoutError, so it lands in the normal
 * error handler and the client sees the standard problem+json 504 — a timeout is not a special
 * case on the wire.
 */
export async function raceWithTimeout(req: Request, run: () => Promise<Response>): Promise<Response> {
  if (config.REQUEST_TIMEOUT_MS <= 0) {
    return run();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = Date.now() + config.REQUEST_TIMEOUT_MS;
  // SEC7-178: open deadline scope for streaming (MCP) so body reading and tool calls share REQUEST_TIMEOUT_MS.
  if (isStreamingPath(req) || isBatchPath(req)) return withRequestDeadline(deadline, run);
  try {
    return await Promise.race([
      withRequestDeadline(deadline, run),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError()), config.REQUEST_TIMEOUT_MS);
      }),
    ]);
  } finally {
    // Whoever won, the timer is dead weight: without this, every fast request would leave a
    // pending timeout behind for the length of the deadline.
    clearTimeout(timer);
  }
}
