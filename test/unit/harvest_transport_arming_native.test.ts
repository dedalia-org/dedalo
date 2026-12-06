/**
 * THE HARVEST TRANSPORT OVERRIDE IS A TEST'S — AT RUN TIME (engineering/OUTBOUND_SPEC.md §3).
 *
 * The harvesting door's deps can carry `hop` (a scripted site in place of the primitive) or
 * `pinned` (a scripted resolver / socket under it): either replaces the SSRF-pinned connect.
 * The door honours one ONLY while `DEDALO_TEST_HARVEST_TRANSPORT=true` arms it (process
 * environment only; set for every run by test/preload/session_db.ts). Unarmed — every
 * installation — it REFUSES, typed and loud, before anything is sent or waited for. This
 * outcome is the invariant; the source census (numisdata_acquisition_seam_scope_native) is
 * defence in depth. OUTCOMES, each on both entries (`harvestFetch`, `interactiveFetch`):
 *  A1 unarmed, deps carrying `hop` → internal.invariant naming the override; the hop never runs;
 *  A2 unarmed, deps carrying `pinned` → refused; its resolver and socket are never called;
 *  A3 armed (the same deps) → the scripted site answers;
 *  A4 unarmed, clock-only deps (`now`, `sleep`, `setTimer`) are no override and are not refused
 *     by this rule (the request then fails on the real network path, never as this refusal);
 *  A5 the map tile relay's source: outside a geo seams scope `geoServiceSeams()` is empty, so
 *     relayDeps() hands the door no override in production — and inside one, unarmed, the
 *     door refuses the relay's `pinned` deps.
 *
 * SITUATION: none — nothing is written, no socket is opened (every transport is a spy).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { processEnvValue } from '../../src/config/env.ts';
import { geoServiceSeams, runWithGeoServiceSeams } from '../../src/core/geo_services/geo_seams.ts';
import {
	type HarvestDeps,
	harvestFetch,
	type InteractiveDeps,
	interactiveFetch,
} from '../../src/core/harvest/harvest.ts';
import { runWithJobSignal } from '../../src/core/media/job_scope.ts';
import type { PinnedHopRequest, PinnedHopResponse } from '../../src/core/security/ssrf_guard.ts';

/** The test seam that arms a transport override (src/config/catalog/security.ts). */
const HARVEST_TRANSPORT_ARMING = 'DEDALO_TEST_HARVEST_TRANSPORT';

const ARMED_BY_PRELOAD = processEnvValue(HARVEST_TRANSPORT_ARMING);

beforeEach(() => {
	// the suite arms every run; each test here sets the state it needs
	expect(ARMED_BY_PRELOAD).toBe('true');
});

afterEach(() => {
	process.env[HARVEST_TRANSPORT_ARMING] = ARMED_BY_PRELOAD;
});

function unarm(): void {
	delete process.env[HARVEST_TRANSPORT_ARMING];
}

/** Records every transport touch: the scripted site, the resolver, the socket. */
function spies() {
	const touched: string[] = [];
	const hop = async (request: PinnedHopRequest): Promise<PinnedHopResponse> => {
		touched.push(`hop ${request.url.toString()}`);
		const headers = new Headers({ 'content-type': 'image/png' });
		const bytes = new TextEncoder().encode('ok');
		return { status: 200, headers, location: null, truncated: false, bytes, bodySkipped: false };
	};
	const pinned = {
		lookup: async (host: string) => {
			touched.push(`lookup ${host}`);
			return [{ address: '93.184.216.34', family: 4 }];
		},
		fetch: async (url: string) => {
			touched.push(`socket ${url}`);
			return new Response('ok', { headers: { 'content-type': 'image/png' } });
		},
	} as unknown as HarvestDeps['pinned'];
	return { touched, hop, pinned };
}

const TILE = 'https://tiles.test/t/1.png';

function harvest(deps: HarvestDeps, hosts = ['tiles.test']) {
	return harvestFetch({ url: TILE, hosts }, deps);
}

function interactive(deps: InteractiveDeps, hosts = ['tiles.test']) {
	return runWithJobSignal(new AbortController().signal, () =>
		interactiveFetch(
			{
				url: TILE,
				hosts,
				mediaTypes: ['image/png'],
				addressFrom: 'registry',
				holder: 'user:arming',
			},
			deps,
		),
	);
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
	const error = (await promise.then(
		() => ({ code: 'resolved', message: '' }),
		(failure: unknown) => failure,
	)) as { code?: string; message?: string };
	return { code: error.code ?? String(error), message: error.message ?? '' };
}

const ENTRIES = [
	['harvestFetch', harvest],
	['interactiveFetch', interactive],
] as const;

describe('the harvesting door honours a transport override only while a test arms it', () => {
	for (const [entry, call] of ENTRIES) {
		test(`A1 ${entry}: unarmed, deps.hop is refused and the scripted site never runs`, async () => {
			const { touched, hop } = spies();
			unarm();
			const failure = await refusal(call({ hop }));
			expect(failure.code).toBe('internal.invariant');
			expect(failure.message).toContain('deps.hop');
			expect(failure.message).toContain(HARVEST_TRANSPORT_ARMING);
			expect(touched).toEqual([]);
		});

		test(`A2 ${entry}: unarmed, deps.pinned is refused and no resolver or socket is called`, async () => {
			const { touched, pinned } = spies();
			unarm();
			const failure = await refusal(call({ pinned }));
			expect(failure.code).toBe('internal.invariant');
			expect(failure.message).toContain('deps.pinned');
			expect(touched).toEqual([]);
		});

		test(`A3 ${entry}: armed, the same scripted site answers`, async () => {
			const { touched, hop } = spies();
			const answer = await call({ hop, now: () => 1_000_000, sleep: async () => {} });
			expect(answer.ok).toBe(true);
			expect(touched).toContain(`hop ${TILE}`);
		});

		test(`A4 ${entry}: unarmed, clock-only deps are no override`, async () => {
			unarm();
			// the URL's host is off the allowlist: the door's own host rule refuses it BEFORE any
			// lookup — reached only because this rule let the clock-only deps through
			const failure = await refusal(
				call({ now: () => 1_000_000, sleep: async () => {}, setTimer: () => {} }, ['other.test']),
			);
			expect(failure.code).not.toBe('resolved');
			expect(failure.message).not.toContain(HARVEST_TRANSPORT_ARMING);
			// …and the same deps plus a hop are refused by THIS rule first
			const { hop, touched } = spies();
			const armedOnly = await refusal(call({ hop, now: () => 1_000_000 }, ['other.test']));
			expect(armedOnly.message).toContain(HARVEST_TRANSPORT_ARMING);
			expect(touched).toEqual([]);
		});
	}

	test('A5 the map tile relay: no geo seams outside a scope; inside one, unarmed, its pinned deps are refused', async () => {
		expect(geoServiceSeams()).toEqual({});
		const { touched, pinned } = spies();
		unarm();
		const failure = await runWithGeoServiceSeams(pinned as object, () => {
			const seams = geoServiceSeams();
			// map_tile.ts relayDeps(): `{ pinned: seams, ...limiter }` when a scope is open
			return refusal(interactive({ pinned: seams }));
		});
		expect(failure.code).toBe('internal.invariant');
		expect(failure.message).toContain('deps.pinned');
		expect(touched).toEqual([]);
	});
});
