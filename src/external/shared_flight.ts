/**
 * ONE IN-FLIGHT CALL FOR EVERY READER OF THE SAME KEY — and a reader that leaves,
 * leaves (RCY-255).
 *
 * The external subsystem coalesces: `cache.ts` hands one record fetch to every reader
 * of the same row key, `search.ts` one search to every reader of the same query. Each
 * map holds a FLIGHT: the shared call, how many readers still wait for it, and a stop
 * signal of its own. The call runs under that signal — not the first reader's — so:
 *
 *   - a reader whose own `signal` fires leaves ITS wait at once (`untilJobStopped`
 *     leaves the shared promise alone) without failing the readers that remain;
 *   - when the LAST reader has gone before the call settled, the flight is dropped
 *     from its map and its stop fires: the door's waiting line (`slot_queue.ts`) gives
 *     the queued call's place up, so a caller who went away frees what it held.
 *
 * The flight's signal reaches the WAIT only, never a request already on the wire
 * (`transport.ts` openAttemptDeadline: the attempt's own deadline bounds it).
 *
 * No module state here: each caller owns its map (`module_state_tripwire` and
 * `external_isolation_tripwire` list them with their SELF-DRAINING lifecycle — an
 * entry is deleted when its call settles or its last reader leaves).
 */

import { jobStoppedError, untilJobStopped } from '../core/harvest/abort.ts';

/** One call in the air, and who still waits for it. */
export class SharedFlight<T> {
	/** Readers still waiting for the outcome. */
	holders = 0;
	settled = false;
	/** The signal the call's waits run under: aborted when the last reader leaves. */
	readonly stop = new AbortController();
	/** The outcome; never rejects unobserved. */
	readonly done: Promise<T>;

	constructor(work: (signal: AbortSignal) => Promise<T>, onSettled: () => void) {
		this.done = work(this.stop.signal).finally(() => {
			this.settled = true;
			onSettled();
		});
		this.done.catch(() => {});
	}
}

/** Map of flights by key — the shape both coalescing maps share. */
export type FlightMap<T> = Map<string, SharedFlight<T>>;

function startFlight<T>(
	flights: FlightMap<T>,
	key: string,
	work: (signal: AbortSignal) => Promise<T>,
): SharedFlight<T> {
	const flight: SharedFlight<T> = new SharedFlight(work, () => {
		if (flights.get(key) === flight) flights.delete(key);
	});
	flights.set(key, flight);
	return flight;
}

/** A reader no longer waits; the last one out of an unsettled flight stops it. */
function leaveFlight<T>(flights: FlightMap<T>, key: string, flight: SharedFlight<T>): void {
	flight.holders--;
	if (flight.holders > 0 || flight.settled) return;
	if (flights.get(key) === flight) flights.delete(key);
	flight.stop.abort();
}

/**
 * The outcome of the call `key` stands for: the flight already in the air, or the one
 * `work` starts (given the flight's stop signal). `signal` is THIS reader's stop: it
 * ends this reader's wait (`security.outbound_failed`, reason `aborted`) and nothing
 * else. Undefined: this reader never leaves early.
 */
export async function joinFlight<T>(
	flights: FlightMap<T>,
	key: string,
	signal: AbortSignal | undefined,
	work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	if (signal?.aborted === true) throw jobStoppedError('limiter');
	const flight = flights.get(key) ?? startFlight(flights, key, work);
	flight.holders++;
	try {
		return await untilJobStopped(flight.done, signal, 'limiter');
	} finally {
		leaveFlight(flights, key, flight);
	}
}

/** Wait until every flight of `flights` has settled (shutdown drain, deterministic gates). */
export async function drainFlights<T>(flights: FlightMap<T>): Promise<void> {
	while (flights.size > 0) {
		await Promise.allSettled([...flights.values()].map((flight) => flight.done));
	}
}
