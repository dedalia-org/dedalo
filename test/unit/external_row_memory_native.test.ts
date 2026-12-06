/**
 * RCX-076 (RC deep audit 2026-11-29) — the external row cache is BOUNDED.
 *
 * It was a bare never-expiring Map: every distinct remote id a reader resolved — a
 * miss included — stayed until the next ontology write. These legs drive more
 * distinct ids than the budget holds through the REAL row layer (fetchExternalRows,
 * only the socket injected) and assert the memory stays inside its budget, keeps
 * the NEWEST rows, that misses cannot evict rows, and that an entry past its hard
 * age is dropped, not served. `test3` carries the Zenon api_config (see
 * external_cache_native). No DB writes.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { resetBreakerForOrigin } from '../../src/external/breaker.ts';
import {
	drainInFlightExternalFetches,
	externalRowCacheStats,
	fetchExternalRows,
} from '../../src/external/cache.ts';
import {
	createRowMemory,
	MISS_HARD_TTL_FLOOR_MS,
	ROW_HARD_TTL_FACTOR,
	ROW_HARD_TTL_FLOOR_MS,
	ROW_MISS_BUDGET_DIVISOR,
} from '../../src/external/row_memory.ts';
import { overrideExternalSettingsForTests } from '../../src/external/settings.ts';
import type { ExternalFetchImpl } from '../../src/external/transport.ts';

const HOST = 'zenon.dainst.org';
const ORIGIN = `https://${HOST}`;
const SECTION = 'test3';
const BUDGET = 64 * 1024;
const SOFT_TTL = 300_000;

/** A fetch stub: ids starting with `9` answer 404, the rest a row; calls counted. */
function stubFetch(): { impl: ExternalFetchImpl; calls: string[] } {
	const calls: string[] = [];
	const impl: ExternalFetchImpl = async (url) => {
		const id = new URL(url).searchParams.get('id') ?? '';
		calls.push(id);
		if (id.startsWith('9')) return new Response('not found', { status: 404 });
		return new Response(
			JSON.stringify({ records: [{ id, title: `title for ${id} `.repeat(8) }], status: 'OK' }),
			{ status: 200 },
		);
	};
	return { impl, calls };
}

function deps(impl: ExternalFetchImpl) {
	return {
		fetchImpl: impl,
		assertPublicUrlImpl: async (uri: string) => ({ url: new URL(uri), addresses: ['141.100.1.1'] }),
	};
}

async function resolveIds(ids: readonly string[], impl: ExternalFetchImpl): Promise<void> {
	await fetchExternalRows(
		ids.map((remoteId) => ({ sectionTipo: SECTION, remoteId, remoteFields: ['id', 'title'] })),
		{ deps: deps(impl), dataLang: 'lg-eng' },
	);
	await drainInFlightExternalFetches();
}

/** Zenon-shaped (nine-digit) ids: `1…` rows, `9…` misses. */
const ids = (lead: '1' | '9', count: number): string[] =>
	Array.from({ length: count }, (_, index) => `${lead}${String(index).padStart(8, '0')}`);

beforeEach(async () => {
	overrideExternalSettingsForTests({
		enabled: true,
		disabledServices: [],
		allowedHosts: [HOST],
		softTtlMs: SOFT_TTL,
		retryAttempts: 0,
		// ONE worker: records are kept in request order, so "the oldest" is well-defined
		// (with four, the keep order follows completion order).
		maxConcurrency: 1,
		rowCacheBytes: BUDGET,
	});
	resetBreakerForOrigin('zenon', ORIGIN);
	await clearOntologyDerivedCaches();
});

afterEach(async () => {
	overrideExternalSettingsForTests(null);
	await drainInFlightExternalFetches();
	resetBreakerForOrigin('zenon', ORIGIN);
	await clearOntologyDerivedCaches();
});

describe('RCX-076: the row cache holds a budget, not every id ever asked', () => {
	test('600 distinct rows: bytes stay inside the row budget, the newest stay, the oldest went', async () => {
		const stub = stubFetch();
		const rowIds = ids('1', 600);
		await resolveIds(rowIds, stub.impl);
		const stats = externalRowCacheStats();
		expect(stats.rowBytes).toBeGreaterThan(0);
		expect(stats.rowBytes).toBeLessThanOrEqual(BUDGET - BUDGET / ROW_MISS_BUDGET_DIVISOR);
		expect(stats.rows).toBeLessThan(600);
		expect(stats.rows).toBeGreaterThan(10);

		// The newest is served from memory (no call); the oldest is fetched again.
		stub.calls.length = 0;
		await resolveIds([rowIds.at(-1) as string], stub.impl);
		expect(stub.calls).toEqual([]);
		await resolveIds([rowIds[0] as string], stub.impl);
		expect(stub.calls).toEqual([rowIds[0] as string]);
	});

	test('a burst of misses stays in the miss budget and never evicts a row', async () => {
		const stub = stubFetch();
		await resolveIds(['100000001'], stub.impl);
		await resolveIds(ids('9', 400), stub.impl);
		const stats = externalRowCacheStats();
		expect(stats.missBytes).toBeGreaterThan(0);
		expect(stats.missBytes).toBeLessThanOrEqual(BUDGET / ROW_MISS_BUDGET_DIVISOR);
		expect(stats.misses).toBeLessThan(400);
		expect(stats.rows).toBe(1);
		stub.calls.length = 0;
		await resolveIds(['100000001'], stub.impl);
		expect(stub.calls).toEqual([]);
	});
});

describe('RCX-076: the hard age through fetchExternalRows (the production read path, its own clock)', () => {
	/** What `id` resolves to at `clock`: where it came from (its fetchedAt) and its status. */
	async function viewAt(id: string, clock: number, impl: ExternalFetchImpl) {
		const now = spyOn(Date, 'now').mockImplementation(() => clock);
		try {
			const views = await fetchExternalRows(
				[{ sectionTipo: SECTION, remoteId: id, remoteFields: ['id', 'title'] }],
				{ deps: deps(impl), dataLang: 'lg-eng' },
			);
			await drainInFlightExternalFetches();
			const view = [...views.values()].find((one) => one.remoteId === id);
			return { fetchedAt: view?.fetchedAt, status: view?.status };
		} finally {
			now.mockRestore();
		}
	}

	test('soft TTL 0: a miss is fetched again past one minute, a row past one day — not served from memory for ever (red if the call site passes a frozen clock or an endless TTL)', async () => {
		overrideExternalSettingsForTests({
			enabled: true,
			disabledServices: [],
			allowedHosts: [HOST],
			softTtlMs: 0,
			retryAttempts: 0,
			maxConcurrency: 1,
			rowCacheBytes: BUDGET,
		});
		await clearOntologyDerivedCaches();
		// the remote answers 404 for the two "missing" ids only while `missing` holds
		const missing = new Set(['900000001', '900000002']);
		const impl: ExternalFetchImpl = async (url) => {
			const id = new URL(url).searchParams.get('id') ?? '';
			if (missing.has(id)) return new Response('not found', { status: 404 });
			return new Response(JSON.stringify({ records: [{ id, title: `t ${id}` }], status: 'OK' }), {
				status: 200,
			});
		};
		const T = 1_900_000_000_000;
		for (const id of ['100000001', '100000002', '900000001', '900000002']) {
			expect((await viewAt(id, T, impl)).fetchedAt).toBe(T);
		}
		missing.clear();
		// a miss: under its floor it is still the memory's (served, refreshed behind)…
		const missUnder = await viewAt('900000001', T + MISS_HARD_TTL_FLOOR_MS - 1_000, impl);
		expect(missUnder).toEqual({ fetchedAt: T, status: 'not_found' });
		// …past it, dropped at read: fetched in the request, and now a row
		const missPast = T + MISS_HARD_TTL_FLOOR_MS + 1_000;
		expect(await viewAt('900000002', missPast, impl)).toEqual({
			fetchedAt: missPast,
			status: 'ok',
		});
		// a row: under its day floor still the memory's…
		const rowUnder = await viewAt('100000001', T + ROW_HARD_TTL_FLOOR_MS - 60_000, impl);
		expect(rowUnder).toEqual({ fetchedAt: T, status: 'ok' });
		// …past it, fetched in the request
		const rowPast = T + ROW_HARD_TTL_FLOOR_MS + 60_000;
		expect((await viewAt('100000002', rowPast, impl)).fetchedAt).toBe(rowPast);
	});
});

describe('RCX-076: the memory itself — hard age, recency, oversize', () => {
	interface Entry {
		status: 'ok' | 'not_found';
		storedAt: number;
		payload?: string;
	}

	test('a row is dropped at its hard age (12 soft TTLs), a miss at one soft TTL', () => {
		const soft = 3 * 60 * 60 * 1000; // 12 × 3 h = 36 h: past the one-day floor
		const memory = createRowMemory<Entry>(() => BUDGET);
		memory.keep('row', { status: 'ok', storedAt: 0 });
		memory.keep('miss', { status: 'not_found', storedAt: 0 });
		expect(memory.read('row', ROW_HARD_TTL_FACTOR * soft - 1, soft)).toBeDefined();
		expect(memory.read('miss', soft - 1, soft)).toBeDefined();
		expect(memory.read('miss', soft, soft)).toBeUndefined();
		expect(memory.read('row', ROW_HARD_TTL_FACTOR * soft, soft)).toBeUndefined();
		expect(memory.stats()).toEqual({ rows: 0, misses: 0, rowBytes: 0, missBytes: 0 });
	});

	test('the floors: soft TTL 0 ("always refresh") still keeps a row a day, a miss a minute', () => {
		const memory = createRowMemory<Entry>(() => BUDGET);
		memory.keep('row', { status: 'ok', storedAt: 0 });
		memory.keep('miss', { status: 'not_found', storedAt: 0 });
		expect(memory.read('row', ROW_HARD_TTL_FLOOR_MS - 1, 0)).toBeDefined();
		expect(memory.read('miss', MISS_HARD_TTL_FLOOR_MS - 1, 0)).toBeDefined();
		expect(memory.read('miss', MISS_HARD_TTL_FLOOR_MS, 0)).toBeUndefined();
		expect(memory.read('row', ROW_HARD_TTL_FLOOR_MS, 0)).toBeUndefined();
	});

	test('a read moves an entry to the young end: the untouched one is evicted first', () => {
		const payload = 'x'.repeat(1_000);
		const memory = createRowMemory<Entry>(() => 8 * 2_400);
		memory.keep('a', { status: 'ok', storedAt: 0, payload });
		memory.keep('b', { status: 'ok', storedAt: 0, payload });
		expect(memory.read('a', 1, SOFT_TTL)).toBeDefined();
		for (const key of ['c', 'd', 'e', 'f', 'g', 'h'])
			memory.keep(key, { status: 'ok', storedAt: 0, payload });
		expect(memory.read('b', 1, SOFT_TTL)).toBeUndefined();
		expect(memory.read('a', 1, SOFT_TTL)).toBeDefined();
	});

	test('an entry larger than its class budget is not kept; a re-keep replaces, never doubles', () => {
		const memory = createRowMemory<Entry>(() => 8 * 1_024);
		memory.keep('huge', { status: 'ok', storedAt: 0, payload: 'x'.repeat(10_000) });
		expect(memory.read('huge', 1, SOFT_TTL)).toBeUndefined();
		memory.keep('k', { status: 'ok', storedAt: 0 });
		const once = memory.stats().rowBytes;
		memory.keep('k', { status: 'ok', storedAt: 1 });
		expect(memory.stats().rowBytes).toBe(once);
		memory.keep('k', { status: 'not_found', storedAt: 2 });
		expect(memory.stats()).toMatchObject({ rows: 0, rowBytes: 0, misses: 1 });
	});
});
