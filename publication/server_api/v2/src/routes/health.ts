/**
 * `GET /health` — the liveness/readiness probe a load balancer polls.
 *
 * Health here means "can this process actually serve data", so it is not a bare
 * "the HTTP server answered": it opens/uses a pooled connection to EVERY
 * configured database and runs `SELECT 1`. A process whose DB is unreachable is
 * useless to a client, and must be taken out of rotation — hence 503 when any
 * database fails, 200 only when all connect.
 *
 * Because it is a probe, it is the one GET the cache layer refuses to cache
 * (middleware/http-cache excludes `/health` by path): a stale "ok" served from
 * an ETag would defeat the entire point of asking.
 */

import { dbNames } from '../config';
import { HEALTH_PROBE_TIMEOUT_MS, API_VERSION as VERSION } from '../constants';
import { dbExecute } from '../db/pool';
import type { HealthResponse } from '../db/types';
import { remainingRequestMs, withinShorterDeadline } from '../security/request-deadline';
import { json } from '../utils/response';

/**
 * A database that HANGS (its host drops packets) must become `error` in the 503 map: left to the
 * request deadline, the response race answered a 504 that names no database (RDA-541).
 */
function probeLimitMs(): number {
  const remaining = remainingRequestMs();
  return remaining === null ? HEALTH_PROBE_TIMEOUT_MS : Math.min(HEALTH_PROBE_TIMEOUT_MS, remaining / 2);
}

/** `SELECT 1` on every configured database. */
async function probeDatabases(): Promise<{ databases: HealthResponse['databases']; allConnected: boolean }> {
  const databases: Record<string, 'connected' | 'error'> = {};
  let allConnected = true;

  // Probe all databases concurrently, and swallow each failure into a per-db
  // status: a probe must always answer with a diagnosis. Letting the error
  // propagate would produce a 500 that says only "something broke", where the
  // operator needs to know WHICH database is down.
  await Promise.all(dbNames.map(async (db) => {
    try {
      await withinShorterDeadline(probeLimitMs(), () => dbExecute(db, 'SELECT 1', [], 'bounded'));
      databases[db] = 'connected';
    } catch {
      databases[db] = 'error';
      allConnected = false;
    }
  }));
  return { databases, allConnected };
}

/**
 * The same probe for the host's own health check when API_KEYS is set (router.ts, security/auth.ts
 * isLocalHealthProbe): the status code and one word, never the database names a key protects.
 */
export async function handleHealthStatus(): Promise<Response> {
  const { allConnected } = await probeDatabases();
  return json({ status: allConnected ? 'ok' : 'error' }, allConnected ? 200 : 503);
}

export async function handleHealth(_req: Request): Promise<Response> {
  const { databases, allConnected } = await probeDatabases();
  const data: HealthResponse = {
    status: allConnected ? 'ok' : 'error',
    databases,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    version: VERSION,
  };

  return json(data, allConnected ? 200 : 503);
}
