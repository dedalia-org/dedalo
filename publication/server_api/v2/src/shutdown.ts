/**
 * The clean stop (RDA-526): no new connection, every request already accepted is answered, then
 * the pools are closed. `server.stop()` resolves once the last answer is out; exiting without
 * waiting for it cut those clients off with an empty reply on every restart.
 *
 * The wait is bounded a little past REQUEST_TIMEOUT_MS — by then every request has its answer or
 * its 504 — and what is left is closed by force, so a supervisor never has to kill the process.
 */

/** Past the deadline, for the last 504 to be written. */
const GRACE_MARGIN_MS = 2000;
/** The wait when requests have no deadline (REQUEST_TIMEOUT_MS=0). */
const GRACE_WITHOUT_DEADLINE_MS = 30_000;

export function shutdownGraceMs(requestTimeoutMs: number): number {
	return requestTimeoutMs > 0 ? requestTimeoutMs + GRACE_MARGIN_MS : GRACE_WITHOUT_DEADLINE_MS;
}

/** What a stop needs of the server. */
export interface Stoppable {
	stop(closeActiveConnections?: boolean): Promise<void>;
}

/** Drain `server` within `graceMs`; true when every request was answered. */
export async function drain(server: Stoppable, graceMs: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), graceMs);
	});
	const drained = await Promise.race([server.stop().then(() => true), expired]);
	clearTimeout(timer);
	if (!drained) void server.stop(true);
	return drained;
}
