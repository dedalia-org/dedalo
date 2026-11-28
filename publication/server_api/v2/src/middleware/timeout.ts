/**
 * The wall-clock bound on a request: past REQUEST_TIMEOUT_MS the caller gets a 504 instead of
 * an open connection. Set REQUEST_TIMEOUT_MS=0 to disable it.
 *
 * A Promise.race only ABANDONS the loser, it cannot cancel it. So the same deadline is also
 * opened as a request scope (security/request-deadline.ts) that the DB layer reads before
 * every statement: each statement is sent with a MariaDB time limit no longer than what is
 * left of the request, and none is sent once the deadline has passed (db/pool.ts). The 504
 * and the end of the database work therefore coincide (RCD-26). The per-statement limit
 * DB_STATEMENT_TIMEOUT_MS applies under it, and alone on the exempt MCP path.
 */

import { config } from '../config';
import { TimeoutError } from '../errors';
import { withRequestDeadline } from '../security/request-deadline';

// The MCP endpoint is exempt: its reply is a `text/event-stream` that stays open for the life
// of an agent's JSON-RPC exchange, so a deadline would not bound a hang — it would guillotine
// a healthy session. Its statements stay bounded one by one (DB_STATEMENT_TIMEOUT_MS).
// The BASE_PATH strip mirrors the router's, since MCP_PATH is a route path.
function isStreamingPath(req: Request): boolean {
  if (!config.MCP_ENABLED) return false;
  try {
    const url = new URL(req.url);
    let pathname = url.pathname;
    if (config.BASE_PATH && pathname.startsWith(config.BASE_PATH)) {
      pathname = pathname.slice(config.BASE_PATH.length) || '/';
    }
    return pathname === config.MCP_PATH;
  } catch {
    return false;
  }
}

/**
 * Run `run()` under the deadline. The rejection is a TimeoutError, so it lands in the normal
 * error handler and the client sees the standard problem+json 504 — a timeout is not a special
 * case on the wire.
 */
export async function raceWithTimeout(req: Request, run: () => Promise<Response>): Promise<Response> {
  if (config.REQUEST_TIMEOUT_MS <= 0 || isStreamingPath(req)) {
    return run();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = Date.now() + config.REQUEST_TIMEOUT_MS;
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
