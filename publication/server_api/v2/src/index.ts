/**
 * Process entrypoint: the Bun.serve boundary. The request handler — the middleware
 * composition and why its order is load-bearing — lives in ./app.ts.
 */

import { handler } from './app';
import { config } from './config';
import { closePools } from './db/pool';
import { describeTarget, idleTimeoutSeconds, listenTarget, type Server, startServer } from './listen';
import { logRequest } from './middleware/logger';
import { captureSocketIp } from './security/client-ip';
import { startRateLimitCleanup, stopRateLimitCleanup } from './security/rate-limiter';
import { drain, shutdownGraceMs } from './shutdown';
import { serverBodyLimit } from './utils/request-body';

// The limiter's per-IP buckets are an in-memory Map; without this sweep an IP that
// calls once and never returns would keep its bucket for the life of the process.
startRateLimitCleanup();

const target = listenTarget(config);
const server = await startServer(target, {
  maxRequestBodySize: serverBodyLimit(config.MAX_BODY_SIZE),
  idleTimeout: idleTimeoutSeconds(config.REQUEST_TIMEOUT_MS),
  async fetch(req: Request, server: Server) {
    // The peer address is only reachable from the server, and only here — capture it
    // before the middleware chain so the rate limiter can bucket per client even when
    // there is no proxy in front of us (see security/client-ip.ts). Over a unix socket
    // there is none (null): the identity is then the proxy's forwarded header alone.
    captureSocketIp(req, server);

    const start = performance.now();
    const res = await handler(req);
    const duration = performance.now() - start;
    logRequest(req, res, duration);
    return res;
  },
});

const where = describeTarget(target);
console.log(`Dédalo Publication API v2 running at ${where}${config.BASE_PATH}`);
console.log(`Deployment mode: ${config.DEPLOYMENT_MODE}`);
console.log(`Documentation: ${where}${config.BASE_PATH}/docs`);

// Both signals drain the same way: stop accepting, answer what was accepted (./shutdown.ts), drop
// the interval that would keep the loop alive, and hand the MariaDB connections back before exiting. Leaving pools open on
// a restart loop is how a read-only user runs out of its connection quota.
async function shutdown(): Promise<void> {
  console.log('Shutting down...');
  if (!(await drain(server, shutdownGraceMs(config.REQUEST_TIMEOUT_MS)))) {
    console.warn('Requests still running past the grace period were cut');
  }
  stopRateLimitCleanup();
  await closePools();
  process.exit(0);
}

// `once`: a second signal takes the default action and ends the process at once.
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
