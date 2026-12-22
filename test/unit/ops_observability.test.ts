/**
 * Observability minimum gate (audit S2-37, WS-E item 4).
 *
 * THE GUARANTEES under test:
 * - logApiAccess emits ONE parseable JSON line with the documented fields
 *   when the flag is on (console capture — no server needed);
 * - every request feeds the counters regardless of the flag;
 * - the /api/v1/counters surface is fail-closed: no session and non-admin
 *   sessions get a plain 404; a global-admin session gets the aggregate;
 * - dispatchRqo emits the access line for gate DENIALS too (the wrapper sits
 *   outside the gates);
 * - the counter STORE (counter_store.ts) is a leaf: it imports nothing, so a
 *   module that only counts never reaches the endpoint's lazy edges.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { accessLogEvent, logApiAccess } from '../../src/core/api/access_log.ts';
import {
	getCounters,
	incrementCounter,
	registerOpsGauge,
	resetCountersForTests,
} from '../../src/core/api/counter_store.ts';
import { collectOpsCounters, handleCountersRequest } from '../../src/core/api/counters.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { emit, renderJson } from '../../src/core/log/emit.ts';
import { type LogRecord, setLogSink } from '../../src/core/log/sink.ts';
import {
	createSession,
	destroySession,
	SESSION_COOKIE,
} from '../../src/core/security/session_store.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	moduleGraph,
	parseLinks,
} from '../helpers/door_census.ts';

/** Every log record (structured events and console calls) written during `work`, through the one sink. */
function captureLogRecords(work: () => void): LogRecord[] {
	const records: LogRecord[] = [];
	const restore = setLogSink(() => (record) => records.push(record));
	try {
		work();
	} finally {
		restore();
	}
	return records;
}

describe('the counter store is a leaf', () => {
	/**
	 * Every module a source loads, by the census's own parser (door_census parseLinks —
	 * the reader lazy_scc_tripwire builds its graph with): static, `export … from`,
	 * import(), require(); a non-literal load is opaque and counts too.
	 */
	const importsOf = (source: string) => {
		const links = parseLinks('src/core/api/probe.ts', source);
		return [...links.edges.map((edge) => edge.specifier), ...(links.opaque ? ['<opaque>'] : [])];
	};

	/** The re-export edges of a source, by the same parser (`export … from`, `export * from`). */
	const reexportsOf = (source: string) =>
		parseLinks('src/core/api/probe.ts', source)
			.edges.filter((edge) => edge.kind === 'reexport')
			.map((edge) => edge.specifier);

	test('counter_store.ts imports nothing; counters.ts (the endpoint) reads it and re-exports none of it', async () => {
		const store = await Bun.file(
			new URL('../../src/core/api/counter_store.ts', import.meta.url),
		).text();
		const endpoint = await Bun.file(
			new URL('../../src/core/api/counters.ts', import.meta.url),
		).text();
		expect(importsOf(store)).toEqual([]);
		expect(importsOf(endpoint)).toContain('./counter_store.ts');
		// No store name passes through the endpoint: a module that counts cannot reach the
		// leaf by naming counters.ts (the re-export that carried the last three is gone).
		expect(reexportsOf(endpoint)).toEqual([]);
	});

	test('OUTCOME: no runtime export of counters.ts is a store value (any spelling, any alias)', async () => {
		// The parser check above reads `export … from`; a local `import { x } …; export { x }`
		// or `export const inc = store.incrementCounter` passes the store through without
		// one. The module objects cannot be spelled around: compare the exported VALUES.
		const store = await import('../../src/core/api/counter_store.ts');
		const endpoint = await import('../../src/core/api/counters.ts');
		const storeValues = new Set<unknown>(Object.values(store));
		expect(storeValues.size).toBeGreaterThan(5); // the store exports its API, so the empty set cannot pass
		const passedThrough = Object.entries(endpoint)
			.filter(([, value]) => storeValues.has(value))
			.map(([name]) => name);
		expect(passedThrough).toEqual([]);
		// Control: the same comparison sees an aliased pass-through.
		const aliased = { inc: store.incrementCounter, own: () => 0 };
		expect(
			Object.entries(aliased)
				.filter(([, value]) => storeValues.has(value))
				.map(([name]) => name),
		).toEqual(['inc']);
	});

	test('the re-export reader sees both re-export forms (the "none" above is not a blind read)', () => {
		const planted = [
			"export { getCounters } from './counter_store.ts';",
			"export * from './counter_store.ts';",
			"import { a } from './a.ts';",
		].join('\n');
		expect(reexportsOf(planted)).toEqual(['./counter_store.ts', './counter_store.ts']);
	});

	test('the scan sees every import form (a leaf is not judged by a blind reader)', () => {
		const planted = [
			"import { a } from './a.ts';",
			"export { b } from './b.ts';",
			"const c = await import('./c.ts');",
			"const d = require('./d.ts');",
			'const e = await import(name);',
		].join('\n');
		expect(importsOf(planted).sort()).toEqual(['./a.ts', './b.ts', './c.ts', './d.ts', '<opaque>']);
	});

	/**
	 * The modules that load the ENDPOINT module (counters.ts) — each with why. A module that
	 * only counts imports counter_store.ts (counters.ts re-exports none of it, pinned above).
	 * An EXACT, reviewed allowlist (file-granular): a new importer is red (it would fuse
	 * itself into the endpoint's graph) until this list is edited in review, and one that
	 * stops loading it is red until it leaves it.
	 */
	const ENDPOINT_IMPORTERS: Readonly<Record<string, string>> = {
		'src/server.ts': 'routes GET /api/v1/counters (handleCountersRequest) — the endpoint itself',
	};

	test('only the listed modules load counters.ts (the endpoint), exactly', () => {
		const corpus = new Map(engineServerFiles().map((entry) => [entry.file, entry.source]));
		expect(corpus.size).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(corpus.has('src/core/api/counters.ts')).toBe(true);
		const graph = moduleGraph(corpus, new Set(['static', 'reexport', 'dynamic', 'require']));
		const importers = [...graph]
			.filter(([, edges]) => edges.some((edge) => edge.to === 'src/core/api/counters.ts'))
			.map(([file]) => file)
			.sort();
		expect(importers).toEqual(Object.keys(ENDPOINT_IMPORTERS).sort());
	});

	test('the endpoint serves the store it reads (ONE registry)', async () => {
		resetCountersForTests();
		incrementCounter('leaf_probe_total', 2);
		const payload = (await collectOpsCounters()) as { counters: Record<string, number> };
		expect(payload.counters.leaf_probe_total).toBe(2);
	});
});

// Reset BEFORE each test too: the counters module is process-global by design,
// so sibling suites that dispatched requests earlier in the same bun process
// have already fed requests_total — the first test must start from zero.
beforeEach(() => resetCountersForTests());
afterEach(() => resetCountersForTests());

describe('structured access log (S2-37)', () => {
	test('counters observe every request even with the log flag off', () => {
		logApiAccess({
			requestId: 'req-1',
			userId: 7,
			apiClass: 'dd_core_api',
			action: 'read',
			status: 200,
			ms: 12.34,
		});
		logApiAccess({
			requestId: 'req-2',
			userId: null,
			apiClass: 'dd_core_api',
			action: 'read',
			status: 401,
			ms: 1,
		});
		const counters = getCounters();
		expect(counters.requests_total).toBe(2);
		expect(counters.requests_4xx).toBe(1);
	});

	test('the JSON line carries the documented fields (accessLogEvent, the one renderer)', () => {
		const line = renderJson(
			accessLogEvent({
				requestId: 'req-3',
				userId: 1,
				apiClass: 'dd_core_api',
				action: 'read',
				status: 200,
				ms: 5,
			}),
		);
		const parsed = JSON.parse(line) as Record<string, unknown>;
		expect(parsed.type).toBe('access');
		expect(parsed.request_id).toBe('req-3');
		expect(parsed.user_id).toBe(1);
		expect(parsed.api).toBe('dd_core_api::read');
		expect(parsed.status).toBe(200);
		expect(typeof parsed.ms).toBe('number');
	});

	test('with the flag off, logApiAccess writes NO access record (whatever console method it would use)', () => {
		expect(config.ops.accessLog).toBe(false);
		const records = captureLogRecords(() =>
			logApiAccess({
				requestId: 'req-4',
				userId: 1,
				apiClass: 'dd_core_api',
				action: 'read',
				status: 200,
				ms: 5,
			}),
		);
		expect(
			records.filter(
				(record) => record.kind === 'event' && record.line.includes('"type":"access"'),
			),
		).toEqual([]);
		// Positive control: the same capture DOES see an access record when one is written.
		const control = captureLogRecords(() =>
			emit(
				accessLogEvent({
					requestId: 'req-5',
					userId: 1,
					apiClass: 'a',
					action: 'b',
					status: 200,
					ms: 1,
				}),
				'json',
			),
		);
		expect(
			control.filter(
				(record) => record.kind === 'event' && record.line.includes('"type":"access"'),
			),
		).toHaveLength(1);
	});

	test('dispatchRqo counts gate denials too', async () => {
		const before = getCounters().requests_total ?? 0;
		const outcome = await dispatchRqo(
			{ action: 'read', source: {} } as never,
			{
				requestId: 'deny-1',
				clientIp: 'local',
				session: null,
				csrfCandidate: null,
			} as never,
		);
		expect(outcome.status).toBe(401); // auth gate denial
		expect(getCounters().requests_total).toBe(before + 1);
	});
});

describe('admin counters endpoint (S2-37, fail-closed)', () => {
	test('no session → 404; non-admin → 404; admin → aggregate payload', async () => {
		const anonymous = await handleCountersRequest(new Request('http://localhost/api/v1/counters'));
		expect(anonymous.status).toBe(404);

		const userToken = createSession(4242, 'ops_test_user', false);
		try {
			const nonAdmin = await handleCountersRequest(
				new Request('http://localhost/api/v1/counters', {
					headers: { cookie: `${SESSION_COOKIE}=${userToken}` },
				}),
			);
			expect(nonAdmin.status).toBe(404);
		} finally {
			destroySession(userToken);
		}

		const adminToken = createSession(-1, 'ops_test_admin', true);
		try {
			const admin = await handleCountersRequest(
				new Request('http://localhost/api/v1/counters', {
					headers: { cookie: `${SESSION_COOKIE}=${adminToken}` },
				}),
			);
			expect(admin.status).toBe(200);
			const payload = (await admin.json()) as Record<string, unknown>;
			expect(payload.counters).toBeDefined();
			expect(payload.requests).toBeDefined();
			expect(payload.media_jobs).toBeDefined();
			// PER-LANE DEPTH (PERF-11): the endpoint must carry {active, queued, max}
			// per job lane, not just the legacy has_headroom boolean — a boolean
			// cannot say WHICH class of work is backed up.
			const mediaJobsGauge = payload.media_jobs as { lanes?: Record<string, unknown> };
			expect(Object.keys(mediaJobsGauge.lanes ?? {}).sort()).toEqual([
				'export',
				'export_file',
				'maintenance',
				'media',
				'rag',
				'transcription',
			]);
			expect(payload.background_jobs).toBeDefined();
		} finally {
			destroySession(adminToken);
		}
	});

	test('collectOpsCounters aggregates without throwing when subsystems are idle', async () => {
		const payload = await collectOpsCounters();
		expect(typeof payload.uptime_s).toBe('number');
		expect(typeof payload.rss_bytes).toBe('number');
	});

	test('registered gauges surface (the boot-time registration seam) and fail soft', async () => {
		registerOpsGauge('ops_test_gauge', () => ({ answer: 42 }));
		registerOpsGauge('ops_test_broken_gauge', () => {
			throw new Error('subsystem down');
		});
		const payload = await collectOpsCounters();
		expect(payload.ops_test_gauge).toEqual({ answer: 42 });
		// A broken gauge reports its error — it must never take the endpoint down. The
		// report carries the registered body + request id, never the thrown text (P2-23);
		// the replacer drops the converter's `debug` block (DEDALO_DEBUG_API_ERRORS: a
		// developer's opt-in ladder, never production).
		const broken = (payload.ops_test_broken_gauge as { error: Record<string, unknown> }).error;
		expect(broken.code).toBe('internal.unexpected');
		expect(broken.subject).toBe('ops_test_broken_gauge');
		expect(typeof broken.request_id).toBe('string');
		expect(
			JSON.stringify(payload, (key, value) => (key === 'debug' ? undefined : value)),
		).not.toContain('subsystem down');
	});
});
