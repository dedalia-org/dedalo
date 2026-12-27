/**
 * The instant ONE request's database work must stop by — the server half of
 * REQUEST_TIMEOUT_MS (RCD-26, audit 2026-11-27).
 *
 * middleware/timeout.ts answers 504 when the deadline passes, but a Promise.race cannot
 * cancel the handler it abandoned: that handler keeps running, keeps its pooled
 * connection, and keeps issuing statements. So the deadline is ALSO carried here, in an
 * AsyncLocalStorage scope the middleware opens around the handler, and db/pool.ts
 * `dbExecute` reads it before every statement:
 *
 *   - a statement is sent with a MariaDB time limit no longer than what is LEFT of the
 *     request, so the server kills it at the deadline and the connection returns to the
 *     pool (db/pool.ts `statementBoundMs`);
 *   - once the deadline has passed, no further statement is sent at all — the abandoned
 *     handler fails at its next query instead of spending the database on an answer
 *     nobody will read.
 *
 * Request-scoped on purpose: requests interleave in one Bun process, so a module-level
 * deadline would let one request cut short another. A /batch envelope re-enters the router
 * in-process and stays inside the SAME scope, so its sub-queries share the one deadline of
 * the HTTP request that carried them. The MCP endpoint, which the response race exempts,
 * opens the same scope around its tool calls itself (mcp/server.ts mcpDeadline, RCX-116).
 * OUTSIDE a scope (a script) there is no request deadline, and the per-statement bound
 * DB_STATEMENT_TIMEOUT_MS alone applies.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const deadlineStore = new AsyncLocalStorage<number>();

/** Run `fn` with its database work bounded by `deadline` (epoch ms). An open scope is kept. */
export function withRequestDeadline<T>(deadline: number, fn: () => T): T {
	if (deadlineStore.getStore() !== undefined) return fn();
	return deadlineStore.run(deadline, fn);
}

/**
 * Run `fn` with a deadline of its own, `ms` from now, or the request's when that is nearer: work
 * that must report its own failure before the request is answered 504 over it (/health).
 */
export function withinShorterDeadline<T>(ms: number, fn: () => T): T {
	const own = Date.now() + ms;
	return deadlineStore.run(Math.min(own, deadlineStore.getStore() ?? own), fn);
}

/** Run `fn` for the process, not for the request that met the need: no request deadline is in force in it. */
export function outsideRequestDeadline<T>(fn: () => T): T {
	return deadlineStore.exit(fn);
}

/**
 * Milliseconds left before the current request's deadline (≤ 0 once it has passed), or
 * null when no request deadline is in force.
 */
export function remainingRequestMs(now: number = Date.now()): number | null {
	const deadline = deadlineStore.getStore();
	return deadline === undefined ? null : deadline - now;
}

/**
 * `work`, or `onStop()`'s answer once the current request's deadline passes first (RCZ-185:
 * /batch, which the response race exempts, bounds its own phases with it — the body read
 * and every sub-query). `onStop` may throw (the body read: a TimeoutError → the envelope's
 * 504) or answer (a sub-query: its inline 504). The abandoned `work` is not cancelled; its
 * database statements are (db/pool.ts). No deadline in force = `work` unraced.
 */
export async function untilRequestDeadline<T>(work: Promise<T>, onStop: () => T): Promise<T> {
	const remaining = remainingRequestMs();
	if (remaining === null) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = new Promise<T>((resolve, reject) => {
		timer = setTimeout(() => {
			try {
				resolve(onStop());
			} catch (error) {
				reject(error);
			}
		}, Math.max(0, remaining));
	});
	try {
		return await Promise.race([work, stop]);
	} finally {
		clearTimeout(timer);
	}
}
