/**
 * THE EXTERNAL DOOR'S WAITING LINE — one per (service, origin), BOUNDED (RCY-255).
 *
 * The door (`transport.ts`) lets at most `DEDALO_EXTERNAL_MAX_CONCURRENCY` calls fly
 * at once towards one service on one host. Until 2026-12-13 the calls past that
 * waited in a hand-rolled FIFO with no length cap, no wait ceiling and no way out:
 * a flood of distinct searches (each holding its encoded URL, its coalescing key and
 * its parsed URL) parked there for as long as the line ahead took, a client that had
 * gone away kept its place, and every user's record view that needed an uncached row
 * of the same service waited behind the flood with no deadline.
 *
 * The line is now the engine's ONE per-key limiter (`core/harvest/origin_limiter.ts`,
 * the primitive the interactive harvesting profile and the geo services stand on),
 * with bounds DERIVED from the operator's existing external keys — no new knob:
 *
 *   - `maxConcurrent` = `DEDALO_EXTERNAL_MAX_CONCURRENCY` (unchanged meaning);
 *   - `maxQueue`      = that × `EXTERNAL_QUEUE_PER_SLOT`: the next caller is refused
 *     at once (`rate.limited`, reason `queue_full`), never parked without bound. The
 *     WEIGHT a waiter holds is bounded at the door before it queues (the request
 *     ceilings in `transport.ts`), so the line's memory is queue × that ceiling;
 *   - `maxWaitMs`     = `DEDALO_EXTERNAL_TIMEOUT_MS` × (1 + `DEDALO_EXTERNAL_RETRY_ATTEMPTS`):
 *     a caller never waits for its slot longer than one call may take once it holds
 *     one — past it, `rate.limited` reason `wait_exceeded`. A person at a search box
 *     is better told "busy" than left waiting; a record read reports the row
 *     `unavailable` (retryable) instead of hanging its page.
 *
 * A WAIT HONOURS THE SIGNAL ITS CALLER PASSES, AND NO OTHER. The limiter reads the
 * running job's signal (`media/job_scope.ts`); this door's calls are SHARED (cache.ts
 * and search.ts hand one in-flight call to every reader of the same key), so the
 * ambient signal of whoever started the call must not decide for the others. So the
 * wait runs under exactly the signal handed in — the shared flight's own
 * (`shared_flight.ts`: aborted when its LAST reader has gone) — or under one that
 * never fires. A stopped wait leaves the line at once (`security.outbound_failed`,
 * reason `aborted`, stage `limiter`) and hands its place on.
 *
 * Module state: ONE `let` holding the limiter for the current bounds. In production
 * the settings are frozen at boot, so exactly one limiter is ever built; a gate that
 * declares other settings (through the settings door's test seam) gets a fresh one, and a
 * call already holding a slot of the previous one keeps it (its release closes over
 * it). The limiter itself is SELF-DRAINING (a key is forgotten once nobody holds or
 * awaits it); keys are a service name and an origin, never request identity.
 * `module_state_tripwire` and `external_isolation_tripwire` list it.
 */

import type { LimiterRelease, OriginLimiter } from '../core/harvest/origin_limiter.ts';
import { createOriginLimiter } from '../core/harvest/origin_limiter.ts';
import { runWithJobSignal } from '../core/media/job_scope.ts';
import { externalSettings } from './settings.ts';

/** Callers that may wait per slot of one (service, origin). */
export const EXTERNAL_QUEUE_PER_SLOT = 16;

/** The line's bounds, derived from the operator's external settings (see the header). */
export interface ExternalLineBounds {
	readonly maxConcurrent: number;
	readonly maxQueue: number;
	readonly maxWaitMs: number;
}

/**
 * The longest delay a timer honours (2^31 − 1 ms, ~24.8 days). A longer one fires AT
 * ONCE, which would turn a generous operator timeout into a line that refuses every
 * waiter immediately — so the wait ceiling is held under it.
 */
const MAX_TIMER_MS = 2_147_483_647;

/** The bounds the current settings give. */
export function externalLineBounds(): ExternalLineBounds {
	const settings = externalSettings();
	return {
		maxConcurrent: settings.maxConcurrency,
		maxQueue: settings.maxConcurrency * EXTERNAL_QUEUE_PER_SLOT,
		maxWaitMs: Math.min(MAX_TIMER_MS, settings.timeoutMs * (1 + settings.retryAttempts)),
	};
}

/** The limiter for the current bounds, and the bounds it was built for. */
let currentLine: { readonly signature: string; readonly limiter: OriginLimiter } | null = null;

function lineFor(bounds: ExternalLineBounds): OriginLimiter {
	const signature = `${bounds.maxConcurrent}/${bounds.maxQueue}/${bounds.maxWaitMs}`;
	if (currentLine?.signature !== signature) {
		currentLine = { signature, limiter: createOriginLimiter(bounds) };
	}
	return currentLine.limiter;
}

/** The (service, origin) key of the line. A service name and a host: never identity. */
export function externalLineKey(service: string, origin: string): string {
	return `${service}|${origin}`;
}

/**
 * Wait for a slot on `key` and HOLD it until the returned release is called (on every
 * exit). Refused `rate.limited` (`queue_full` / `wait_exceeded`), or stopped
 * (`security.outbound_failed`, reason `aborted`) once `signal` fires — see the header.
 */
export function acquireExternalSlot(
	key: string,
	signal: AbortSignal | undefined,
): Promise<LimiterRelease> {
	const limiter = lineFor(externalLineBounds());
	// A signal that never fires stands in for "none": the ambient job signal must not.
	const waitSignal = signal ?? new AbortController().signal;
	return runWithJobSignal(waitSignal, () => limiter.acquire(key));
}

/** Slots held on `key` right now — observability for the gates. */
export function externalSlotsInFlight(key: string): number {
	return currentLine?.limiter.inFlight(key) ?? 0;
}

/** Callers waiting on `key` right now — observability for the gates. */
export function externalSlotsWaiting(key: string): number {
	return currentLine?.limiter.waiting(key) ?? 0;
}
