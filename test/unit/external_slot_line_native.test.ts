/**
 * THE EXTERNAL DOOR'S WAITING LINE IS BOUNDED (RCY-255).
 *
 * Until 2026-12-13 the calls past `DEDALO_EXTERNAL_MAX_CONCURRENCY` waited in a FIFO
 * with no length cap, no wait ceiling and no way out, and each held its full encoded
 * URL (plus a coalescing key and a parsed copy) until the line drained. This gate
 * proves, by OUTCOME at the door (`fetchExternalJson`) and through the coalescing
 * layer (`shared_flight.ts`, which search.ts and cache.ts stand on):
 *
 *   - a full line refuses the next caller at once: `rate.limited`, `queue_full`;
 *   - a caller that waited its ceiling is refused: `rate.limited`, `wait_exceeded`;
 *   - a caller whose signal fires leaves the line, and a SHARED call gives its place
 *     up only when its LAST reader has gone (a search's client signal included);
 *   - a request past the weight ceiling is refused BEFORE it is keyed or queued;
 *   - a half-open probe refused in the line is given back (no wedged circuit);
 *   - control: normal traffic flows, never above the ceiling, and every slot comes back.
 *
 * NO NETWORK: the fetch and the SSRF guard are stubs; a "held" call is a fetch that
 * waits on a gate the leg opens. Generic `test` TLD (test3 binds the zenon adapter).
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { catalogEntry } from '../../src/config/catalog/index.ts';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { searchFailed } from '../../src/core/api/handlers/dd_external_api.ts';
import { type DedaloError, isDedaloError } from '../../src/core/errors/index.ts';
import { checkBreaker, recordFailure, resetBreakerForOrigin } from '../../src/external/breaker.ts';
import { drainInFlightExternalFetches, fetchExternalRows } from '../../src/external/cache.ts';
import type { ExternalServiceModel } from '../../src/external/descriptor_types.ts';
import {
	activeExternalSearches,
	drainInFlightExternalSearches,
	searchExternalService,
} from '../../src/external/search.ts';
import { zenon } from '../../src/external/services/zenon.ts';
import { overrideExternalSettingsForTests } from '../../src/external/settings.ts';
import { type FlightMap, joinFlight } from '../../src/external/shared_flight.ts';
import { EXTERNAL_QUEUE_PER_SLOT } from '../../src/external/slot_queue.ts';
import {
	activeConcurrency,
	EXTERNAL_MAX_URL_CHARS,
	type ExternalFetchImpl,
	fetchExternalJson,
	type TransportDeps,
	waitingForConcurrency,
} from '../../src/external/transport.ts';

const HOST = 'zenon.dainst.org';
const ORIGIN = `https://${HOST}`;
const RECORD_URL = `${ORIGIN}/api/v1/record?id=000848571`;
const request = { url: RECORD_URL, method: 'GET' as const };
/** The holder's OWN attempt deadline is long, so the LINE's ceiling is what a leg measures. */
const PATIENT: ExternalServiceModel = { ...zenon, timeoutMs: 10_000 };

/** Every held door a leg opened — opened again after each leg, so a red leg leaks nothing. */
const heldDoors: (() => void)[] = [];

/** A door whose fetches wait on `open()`; counts every fetch that reached the "socket". */
function heldDoor(): { deps: TransportDeps; fetches: () => number; open: () => void } {
	let fetches = 0;
	let open: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	heldDoors.push(() => open());
	const fetchImpl: ExternalFetchImpl = async () => {
		fetches++;
		await gate;
		return new Response(JSON.stringify({ records: [{ id: '000848571' }], status: 'OK' }));
	};
	const assertPublicUrlImpl = async (uri: string) => ({
		url: new URL(uri),
		addresses: ['141.100.1.1'],
	});
	return { deps: { fetchImpl, assertPublicUrlImpl }, fetches: () => fetches, open };
}

/** Wait (real time, bounded) until `condition` holds. */
async function until(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error('condition never held');
		await Bun.sleep(1);
	}
}

/** The settled failure of `work` (a leg that expects a refusal). */
async function failureOf(work: Promise<unknown>): Promise<DedaloError> {
	const outcome = await work.then(
		() => null,
		(error: unknown) => error,
	);
	if (!isDedaloError(outcome)) throw new Error(`expected a DedaloError, got ${String(outcome)}`);
	return outcome;
}

function settle(lineWaitMs: number, maxConcurrency = 1): void {
	overrideExternalSettingsForTests({
		enabled: true,
		disabledServices: [],
		allowedHosts: [HOST],
		maxConcurrency,
		retryAttempts: 0,
		// The line's wait ceiling is timeoutMs × (1 + retryAttempts).
		timeoutMs: lineWaitMs,
		breakerCooldownMs: 1000,
	});
}

/** The door is idle: nobody holds a slot, nobody waits. */
function expectIdle(): void {
	expect(activeConcurrency('zenon', ORIGIN)).toBe(0);
	expect(waitingForConcurrency('zenon', ORIGIN)).toBe(0);
}

beforeEach(() => {
	resetBreakerForOrigin('zenon', ORIGIN);
});

afterEach(async () => {
	// A leg that went red must not leave a slot held or a caller queued for the next one.
	for (const open of heldDoors.splice(0)) open();
	await until(
		() => activeConcurrency('zenon', ORIGIN) === 0 && waitingForConcurrency('zenon', ORIGIN) === 0,
	).catch(() => {});
	await drainInFlightExternalSearches();
	overrideExternalSettingsForTests(null);
	resetBreakerForOrigin('zenon', ORIGIN);
});

describe('the line has a LENGTH', () => {
	test('a full line refuses the next caller at once (rate.limited, queue_full)', async () => {
		settle(10_000);
		const door = heldDoor();
		const holder = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		await until(() => door.fetches() === 1);
		const waiters = Array.from({ length: EXTERNAL_QUEUE_PER_SLOT }, () =>
			fetchExternalJson({ model: PATIENT, request, deps: door.deps }),
		);
		await until(() => waitingForConcurrency('zenon', ORIGIN) === EXTERNAL_QUEUE_PER_SLOT);

		const startedAt = Date.now();
		const refused = await failureOf(
			fetchExternalJson({ model: PATIENT, request, deps: door.deps }),
		);
		expect(refused.code).toBe('rate.limited');
		expect(refused.coordinates?.reason).toBe('queue_full');
		expect(Date.now() - startedAt).toBeLessThan(1000); // refused, never parked
		expect(waitingForConcurrency('zenon', ORIGIN)).toBe(EXTERNAL_QUEUE_PER_SLOT);

		door.open();
		await Promise.all([holder, ...waiters]);
		expect(door.fetches()).toBe(1 + EXTERNAL_QUEUE_PER_SLOT); // the refused one never fetched
		expectIdle();
	});
});

describe('the operator docs state the bound the code enforces', () => {
	test('DEDALO_EXTERNAL_MAX_CONCURRENCY names the line length per slot', () => {
		const doc = catalogEntry('DEDALO_EXTERNAL_MAX_CONCURRENCY').doc;
		expect(doc).toContain(`at most ${EXTERNAL_QUEUE_PER_SLOT} requests`);
		expect(doc).not.toContain('rather than being refused');
	});
});

describe('the line has a WAIT CEILING', () => {
	test('a caller still waiting at its ceiling is refused (rate.limited, wait_exceeded)', async () => {
		settle(40);
		const door = heldDoor();
		const holder = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		await until(() => door.fetches() === 1);

		const refused = await failureOf(
			fetchExternalJson({ model: PATIENT, request, deps: door.deps }),
		);
		expect(refused.code).toBe('rate.limited');
		expect(refused.coordinates?.reason).toBe('wait_exceeded');
		// It LEFT the line: nothing waits behind the holder any more.
		expect(waitingForConcurrency('zenon', ORIGIN)).toBe(0);
		expect(activeConcurrency('zenon', ORIGIN)).toBe(1);

		door.open();
		await holder;
		expect(door.fetches()).toBe(1);
		expectIdle();
	});
});

describe('a BUSY door degrades the answer — it is not a defect', () => {
	test('a record read refused by the line: row unavailable, counted, not logged', async () => {
		settle(40);
		const door = heldDoor();
		const holder = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		await until(() => door.fetches() === 1);
		const before = getCounters().external_line_refusals ?? 0;
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			const views = await fetchExternalRows(
				[{ sectionTipo: 'test3', remoteId: '000100777', remoteFields: ['id'] }],
				{ deps: door.deps, dataLang: 'lg-eng' },
			);
			const view = views.get('test3|000100777');
			expect(view?.status).toBe('unavailable');
			expect(view?.row).toBeNull();
			expect(errors).not.toHaveBeenCalled();
		} finally {
			errors.mockRestore();
		}
		expect((getCounters().external_line_refusals ?? 0) - before).toBe(1);

		door.open();
		await holder;
		await drainInFlightExternalFetches();
		expect(door.fetches()).toBe(1);
		expectIdle();
	});

	test('a search refused by the line answers the degradation envelope, rate.limited', async () => {
		const busy = await failureOf(
			(async () => {
				settle(40);
				const door = heldDoor();
				const holder = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
				await until(() => door.fetches() === 1);
				try {
					return await fetchExternalJson({ model: PATIENT, request, deps: door.deps });
				} finally {
					door.open();
					await holder;
				}
			})(),
		);
		const answer = await searchFailed('busy-req', 'zenon', busy);
		expect(answer.status).toBe(200);
		const body = answer.body as Record<string, unknown>;
		expect(body.ok).toBe(true);
		expect(body.data).toEqual({ context: [], data: [] });
		expect(body.notices).toEqual([
			{
				code: 'rate.limited',
				label_key: 'error_rate_limited',
				retryable: true,
				details: { service: 'zenon', reason: 'wait_exceeded' },
			},
		]);
		expect((body.source_status as { state?: string }).state).toBe('unavailable');
		// Control: a request-weight refusal is the caller's error, rethrown to the converter.
		const heavy = await failureOf(
			fetchExternalJson({
				model: PATIENT,
				request: { url: `${RECORD_URL}&q=${'a'.repeat(EXTERNAL_MAX_URL_CHARS)}`, method: 'GET' },
			}),
		);
		await expect(searchFailed('heavy-req', 'zenon', heavy)).rejects.toBe(heavy);
		expectIdle();
	});
});

describe('a generous operator timeout does not turn the ceiling into "refuse at once"', () => {
	test('a wait ceiling past the timer maximum (2^31 − 1 ms) still waits', async () => {
		settle(3_000_000_000); // × (1 + 0 retries): past what a timer honours
		const door = heldDoor();
		const holder = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		await until(() => door.fetches() === 1);
		const waiter = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		await until(() => waitingForConcurrency('zenon', ORIGIN) === 1);
		await Bun.sleep(20);
		expect(waitingForConcurrency('zenon', ORIGIN)).toBe(1); // still in line, not refused

		door.open();
		await Promise.all([holder, waiter]);
		expect(door.fetches()).toBe(2);
		expectIdle();
	});
});

describe('a caller that goes away LEAVES the line', () => {
	test('a waiter whose signal fires leaves at once; the slot still flows', async () => {
		settle(10_000);
		const door = heldDoor();
		const holder = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		await until(() => door.fetches() === 1);
		const stop = new AbortController();
		const waiter = fetchExternalJson({
			model: PATIENT,
			request,
			deps: door.deps,
			signal: stop.signal,
		});
		await until(() => waitingForConcurrency('zenon', ORIGIN) === 1);

		stop.abort();
		const stopped = await failureOf(waiter);
		expect(stopped.code).toBe('security.outbound_failed');
		expect(stopped.coordinates?.reason).toBe('aborted');
		expect(stopped.coordinates?.stage).toBe('limiter');
		expect(waitingForConcurrency('zenon', ORIGIN)).toBe(0);

		door.open();
		await holder;
		// The slot came back: the next caller takes it and reaches the socket.
		await fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		expect(door.fetches()).toBe(2);
		expectIdle();
	});

	test('a SHARED call gives its place up only when its LAST reader has gone', async () => {
		settle(10_000);
		const door = heldDoor();
		const holder = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		await until(() => door.fetches() === 1);
		const flights: FlightMap<unknown> = new Map();
		const work = (flightSignal: AbortSignal) =>
			fetchExternalJson({ model: PATIENT, request, deps: door.deps, signal: flightSignal });
		const first = new AbortController();
		const second = new AbortController();
		const readerA = joinFlight(flights, 'k', first.signal, work);
		const readerB = joinFlight(flights, 'k', second.signal, work);
		await until(() => waitingForConcurrency('zenon', ORIGIN) === 1); // ONE call for both

		first.abort();
		expect((await failureOf(readerA)).coordinates?.reason).toBe('aborted');
		// B still waits for it: the call keeps its place.
		await Bun.sleep(5);
		expect(waitingForConcurrency('zenon', ORIGIN)).toBe(1);
		expect(flights.size).toBe(1);

		second.abort();
		expect((await failureOf(readerB)).coordinates?.reason).toBe('aborted');
		await until(() => waitingForConcurrency('zenon', ORIGIN) === 0); // the place is given up
		expect(flights.size).toBe(0);

		door.open();
		await holder;
		expect(door.fetches()).toBe(1); // the abandoned call never reached the socket
		expectIdle();
	});

	test("a search whose client went away leaves the line (the handler's clientSignal)", async () => {
		settle(10_000);
		const door = heldDoor();
		const holder = fetchExternalJson({ model: PATIENT, request, deps: door.deps });
		await until(() => door.fetches() === 1);
		const client = new AbortController();
		const search = searchExternalService({
			sectionTipo: 'test3',
			terms: ['casana'],
			remoteFields: ['id'],
			dataLang: 'lg-eng',
			deps: door.deps,
			signal: client.signal,
		});
		await until(() => waitingForConcurrency('zenon', ORIGIN) === 1);

		client.abort();
		expect((await failureOf(search)).coordinates?.reason).toBe('aborted');
		await until(() => waitingForConcurrency('zenon', ORIGIN) === 0);
		expect(activeExternalSearches()).toBe(0);

		door.open();
		await holder;
		expect(door.fetches()).toBe(1);
		expectIdle();
	});
});

describe('a request heavier than the door sends is refused BEFORE it is keyed or queued', () => {
	test('a URL past the ceiling: request.budget_exceeded, no resolve, no fetch, no place', async () => {
		settle(10_000);
		const door = heldDoor();
		const resolved: string[] = [];
		const deps: TransportDeps = {
			...door.deps,
			assertPublicUrlImpl: async (uri) => {
				resolved.push(uri);
				return { url: new URL(uri), addresses: ['141.100.1.1'] };
			},
		};
		const long = `${RECORD_URL}&q=${'a'.repeat(EXTERNAL_MAX_URL_CHARS)}`;
		const refused = await failureOf(
			fetchExternalJson({ model: PATIENT, request: { url: long, method: 'GET' }, deps }),
		);
		expect(refused.code).toBe('request.budget_exceeded');
		expect(refused.details).toEqual({ bound: 'external_url', limit: EXTERNAL_MAX_URL_CHARS });
		expect(resolved).toHaveLength(0);
		expect(door.fetches()).toBe(0);
		expectIdle();
		// Positive control on the SAME stubs: a request within the ceiling is resolved.
		door.open();
		await fetchExternalJson({ model: PATIENT, request, deps });
		expect(resolved).toHaveLength(1);
		expect(door.fetches()).toBe(1);
	});

	test('the PARSED form is held to it too (percent-encoding lengthens a URL)', async () => {
		settle(10_000);
		const door = heldDoor();
		// 2 000 'é' are 2 000 characters raw and 12 000 once encoded (%C3%A9).
		const raw = `${RECORD_URL}&q=${'é'.repeat(2000)}`;
		expect(raw.length).toBeLessThan(EXTERNAL_MAX_URL_CHARS);
		const refused = await failureOf(
			fetchExternalJson({ model: PATIENT, request: { url: raw, method: 'GET' }, deps: door.deps }),
		);
		expect(refused.code).toBe('request.budget_exceeded');
		expect(door.fetches()).toBe(0);
		expectIdle();
	});

	test('the RAW form is weighed too: a request holds what it was built as', async () => {
		settle(10_000);
		const door = heldDoor();
		door.open();
		// Over the ceiling as built, a short URL once parsed ('./' segments fold away).
		const raw = `${ORIGIN}/api/v1/record/${'./'.repeat(EXTERNAL_MAX_URL_CHARS)}?id=000848571`;
		expect(new URL(raw).href.length).toBeLessThan(EXTERNAL_MAX_URL_CHARS);
		const refused = await failureOf(
			fetchExternalJson({ model: PATIENT, request: { url: raw, method: 'GET' }, deps: door.deps }),
		);
		expect(refused.code).toBe('request.budget_exceeded');
		expect(door.fetches()).toBe(0);
		expectIdle();
	});

	test('a search whose built URL is past it is refused before a coalescing key exists', async () => {
		settle(10_000);
		const door = heldDoor();
		// An already-stopped caller: had the request been keyed and joined first, the
		// refusal would be the stop (`aborted`), not the weight.
		const gone = new AbortController();
		gone.abort();
		const refused = await failureOf(
			searchExternalService({
				sectionTipo: 'test3',
				terms: ['ñ'.repeat(EXTERNAL_MAX_URL_CHARS / 4)],
				remoteFields: ['id'],
				dataLang: 'lg-eng',
				deps: door.deps,
				signal: gone.signal,
			}),
		);
		expect(refused.code).toBe('request.budget_exceeded');
		expect(activeExternalSearches()).toBe(0);
		expect(door.fetches()).toBe(0);
		expectIdle();
	});

	test('control: a URL just under the ceiling is sent', async () => {
		settle(10_000);
		const door = heldDoor();
		door.open();
		const prefix = `${RECORD_URL}&q=`;
		const url = `${prefix}${'a'.repeat(EXTERNAL_MAX_URL_CHARS - prefix.length)}`;
		expect(url.length).toBe(EXTERNAL_MAX_URL_CHARS);
		await fetchExternalJson({ model: PATIENT, request: { url, method: 'GET' }, deps: door.deps });
		expect(door.fetches()).toBe(1);
		expectIdle();
	});
});

describe('a half-open probe refused in the line is given back', () => {
	test('the circuit is not wedged: the next caller is admitted as the probe', async () => {
		settle(40);
		const door = heldDoor();
		const at = 5000;
		const clock: TransportDeps = { ...door.deps, now: () => at };
		// Admitted while closed, and holding the only slot.
		const holder = fetchExternalJson({ model: PATIENT, request, deps: clock });
		await until(() => door.fetches() === 1);
		// The circuit opens (three service failures) and its cooldown passes.
		for (let failure = 0; failure < 3; failure++) recordFailure('zenon', ORIGIN, at - 2000);

		const refused = await failureOf(fetchExternalJson({ model: PATIENT, request, deps: clock }));
		expect(refused.coordinates?.reason).toBe('wait_exceeded');
		// That call was THE probe; refused before any socket, it must give the probe back.
		expect(checkBreaker('zenon', ORIGIN, at)).toBe('probe');

		door.open();
		await holder;
		expectIdle();
	});
});

describe('control: normal traffic flows', () => {
	test('a burst within the line is served, never above the ceiling, every slot returned', async () => {
		settle(10_000, 2);
		let inFlight = 0;
		let peak = 0;
		const fetchImpl: ExternalFetchImpl = async () => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await Bun.sleep(1);
			inFlight--;
			return new Response(JSON.stringify({ ok: true }));
		};
		const deps: TransportDeps = {
			fetchImpl,
			assertPublicUrlImpl: async (uri) => ({ url: new URL(uri), addresses: ['141.100.1.1'] }),
		};
		const burst = 2 * (1 + EXTERNAL_QUEUE_PER_SLOT);
		const answers = await Promise.all(
			Array.from({ length: burst }, () => fetchExternalJson({ model: PATIENT, request, deps })),
		);
		expect(answers).toHaveLength(burst);
		expect(peak).toBe(2);
		expectIdle();
	});
});
