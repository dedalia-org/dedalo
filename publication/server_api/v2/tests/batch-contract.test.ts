/**
 * The /batch envelope's contract, through the real middleware chain (src/app.ts):
 *
 *   RCY-272 — sub-queries run concurrently and each read is probed before it is sent, but the
 *             probe compared against totals that only grow AFTER a read returns: N sibling
 *             probes all saw an empty budget and all N reads were sent. A probe now RESERVES
 *             what it measured, so a sibling that would not fit beside it is never sent.
 *   RCY-277 — the envelope is 200 and a request stop (413/429/504) arrives per sub-query,
 *             inline (WC-2026-12-11-publication-api-v2-batch-stops-inline): the spec no longer
 *             promises an envelope 413 the server never sends.
 *   RCY-351 — the forbidden-endpoint guard ran on the raw path while dispatch routes the
 *             dot-segment-normalised one: '/x/../health', '/./docs', '/%2e/openapi.yaml'
 *             passed it and ran the meta routes. The guard now judges the routed path, and a
 *             path that is not origin-relative ('//health') is refused.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { config, dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import { PROBE_ALIAS } from '../src/db/result-probe';
import type { DbRow } from '../src/db/types';
import { TimeoutError } from '../src/errors';
import { raceWithTimeout } from '../src/middleware/timeout';
import { dispatchRouted } from '../src/router';
import { estimateResultBytes, withRequestBudget } from '../src/security/request-budget';
import { executeBatch } from '../src/services/batch.service';
import { invalidateSchemaCache } from '../src/services/schema.service';
import { serverBodyLimit } from '../src/utils/request-body';

const DB = dbNames[0] as string;
/** How long a statement on the `slow` table takes (the RCZ-185 leg's deadline is far shorter). */
const SLOW_MS = 600;
// 500 rows of 40 KB: ~20 MB a half — each fits the ~32 MB budget alone, two do not.
const TEXT = 'x'.repeat(40_000);
const srcRows = Array.from({ length: 1000 }, (_, i) => ({
	section_id: i + 1,
	transcription: TEXT,
}));
const COLUMNS = ['section_id', 'transcription'];

const sent: string[] = [];
const probeOf = new RegExp(
	`^SELECT COUNT\\(\\*\\) AS probe_rows, .* FROM \\((.*)\\) AS ${PROBE_ALIAS}$`,
	's',
);

function rowsFor(sql: string, params: unknown[]): DbRow[] {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return params[0] === 'src' || params[0] === 'slow'
			? COLUMNS.map((name) => ({ COLUMN_NAME: name, DATA_TYPE: 'text' }))
			: [];
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	if (sql.includes('COUNT(*)')) return [{ total: srcRows.length }];
	const [limit, offset] = params.slice(-2).map(Number);
	// Only the projected columns come back, as MariaDB answers.
	const names = [...(/^\s*SELECT (.+?) FROM/s.exec(sql)?.[1] ?? '').matchAll(/`(\w+)`/g)].map(
		(match) => match[1] as string,
	);
	return srcRows
		.slice(offset, offset + limit)
		.map((row) => Object.fromEntries(names.map((name) => [name, row[name as keyof typeof row]])));
}

// The seam plays the probes too ({ probes: true }) and YIELDS on every statement, so sibling
// sub-queries interleave as they do on a real pool.
async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	sent.push(sql);
	await Bun.sleep(1);
	// the RCZ-185 leg's slow table: any statement on it outlives the short request deadline
	if (sql.includes('`slow`')) await Bun.sleep(SLOW_MS);
	const inner = probeOf.exec(sql)?.[1];
	if (inner === undefined) return rowsFor(sql, params);
	const rows = rowsFor(inner, params);
	return [{ probe_rows: rows.length, probe_chars: estimateResultBytes(rows) }];
}

beforeAll(() => __setTestDbExecute(seam, { probes: true }));
afterAll(() => __setTestDbExecute(null));
afterEach(() => {
	sent.length = 0;
	invalidateSchemaCache();
});

let ipSeq = 0;
async function batch(queries: unknown[]): Promise<{
	status: number;
	body: { results: Array<{ id: string; status: number; problem?: { type: string } }> };
}> {
	const res = await handler(
		new Request('http://localhost/batch', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.18.72.${++ipSeq}` },
			body: JSON.stringify({ queries }),
		}),
	);
	return { status: res.status, body: (await res.json()) as never };
}

const half = (id: string, offset: number) => ({
	id,
	path: `/${DB}/tables/src/records`,
	params: { limit: 500, offset },
});
const reads = () =>
	sent.filter(
		(sql) => /FROM `src`/.test(sql) && !sql.includes(PROBE_ALIAS) && !sql.includes('COUNT('),
	);

describe('RCY-272: a probe reserves what it measured — the sibling that would not fit is never sent', () => {
	test('two halves that each fit alone: ONE read is sent, the other half is a 413', async () => {
		const { status, body } = await batch([half('a', 0), half('b', 500)]);
		expect(status).toBe(200);
		expect(body.results.map((result) => result.status).sort()).toEqual([200, 413]);
		expect(reads(), 'both ~20 MB halves were read before the 413').toHaveLength(1);
	});

	test('CONTROL: two small halves both fit and both are read', async () => {
		const small = (id: string) => ({
			id,
			path: `/${DB}/tables/src/records`,
			params: { limit: 10, fields: 'section_id' },
		});
		const { body } = await batch([small('a'), small('b')]);
		expect(body.results.map((result) => result.status)).toEqual([200, 200]);
		expect(reads()).toHaveLength(2);
	});
});

describe('RCY-277: a request stop arrives inline, under a 200 envelope — and the spec says so', () => {
	test('the stopped sub-query carries the response-too-large problem; the envelope is 200', async () => {
		const { status, body } = await batch([half('a', 0), half('b', 500)]);
		expect(status).toBe(200);
		const stopped = body.results.find((result) => result.status === 413);
		expect(stopped?.problem?.type).toEndWith('/response-too-large');
	});

	test('the openapi /batch operation does not promise an envelope 413', async () => {
		const spec = await Bun.file(new URL('../src/docs/openapi.yaml', import.meta.url)).text();
		// The /batch path item: from its key to the next path key at the same indent.
		const operation = /\n {2}\/batch:\n([\s\S]*?)\n {2}\/[a-z]/.exec(spec)?.[1] ?? '';
		expect(operation).toContain('responses:');
		// The envelope's only 413 is about the body it was sent (RDA-825), never about its answer.
		expect(/'413':\n\s+\$ref: '(.+)'/.exec(operation)?.[1]).toBe(
			'#/components/responses/RequestTooLarge',
		);
		expect(operation).toContain('inline');
	});
});

describe('RCY-351: the forbidden-endpoint guard judges the path dispatch routes', () => {
	const forbidden = [
		'/x/../health',
		'/./docs',
		'/%2e/openapi.yaml',
		'/a/b/../../health',
		'/HEALTH',
		'//health',
		'/\\health',
		// RCZ-172: dot-segment removal that LEAVES a leading '//' — a second parse read it as
		// protocol-relative (host 'x', path '/health') and ran the meta route.
		'/.//x/health',
		'/x/..//y/docs',
		'/%2e//y/openapi.yaml',
		'/.//x/openapi.yaml',
	];

	for (const path of forbidden) {
		test(`${JSON.stringify(path)} is refused inline with a 400, never run`, async () => {
			const { body } = await batch([{ id: 'q', path }]);
			expect(body.results[0]?.status).toBe(400);
			expect(sent.filter((sql) => sql.includes('SELECT 1'))).toEqual([]);
		});
	}

	test('an UNPARSEABLE path is that query’s inline 400 — the batch stays 200 and its sibling is served', async () => {
		const { status, body } = await batch([
			{ id: 'bad', path: '//[' },
			{ id: 'ok', path: `/${DB}/tables/src/records`, params: { limit: 1, fields: 'section_id' } },
		]);
		expect(status).toBe(200);
		expect(body.results.map((result) => [result.id, result.status])).toEqual([
			['bad', 400],
			['ok', 200],
		]);
	});

	test('RCZ-172: dispatchRouted routes the judged pathname AS IS — never a second parse', async () => {
		// '//x/health' parsed again is host 'x' + path '/health' (the meta route); routed as
		// judged it is no route at all.
		const res = await dispatchRouted('GET', '//x/health', '');
		expect(res.status).toBe(404);
		expect(sent.filter((sql) => sql.includes('SELECT 1'))).toEqual([]);
	});

	test('CONTROL: a data route reached through a dot segment is routed (it is the same route)', async () => {
		const { body } = await batch([
			{
				id: 'q',
				path: `/x/../${DB}/tables/src/records`,
				params: { limit: 1, fields: 'section_id' },
			},
		]);
		expect(body.results[0]?.status).toBe(200);
	});
});

describe('RCZ-185: a sub-query past the request deadline is an INLINE 504 — the siblings keep their data', () => {
	test('[fast, slow] under a short deadline: envelope 200, fast 200 with its rows, slow 504 inline', async () => {
		const saved = config.REQUEST_TIMEOUT_MS;
		config.REQUEST_TIMEOUT_MS = 150;
		try {
			const started = Date.now();
			const res = await handler(
				new Request('http://localhost/batch', {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						'x-forwarded-for': `198.18.73.${++ipSeq}`,
					},
					body: JSON.stringify({
						queries: [
							{
								id: 'fast',
								path: `/${DB}/tables/src/records`,
								params: { limit: 2, fields: 'section_id' },
							},
							{
								id: 'slow',
								path: `/${DB}/tables/slow/records`,
								params: { limit: 2, fields: 'section_id' },
							},
						],
					}),
				}),
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				results: Array<{
					id: string;
					status: number;
					data?: { data?: unknown[] };
					problem?: { status: number; type: string };
				}>;
			};
			const byId = Object.fromEntries(body.results.map((result) => [result.id, result]));
			expect(byId.fast?.status).toBe(200);
			expect(byId.fast?.data?.data).toHaveLength(2);
			expect(byId.slow?.status).toBe(504);
			expect(byId.slow?.problem?.status).toBe(504);
			// answered at the deadline, not after the slow statement
			expect(Date.now() - started).toBeLessThan(SLOW_MS);
		} finally {
			config.REQUEST_TIMEOUT_MS = saved;
		}
	});
});

describe('RDA-825: a body over MAX_BODY_SIZE is a problem the caller can read, on both POST doors', () => {
	const post = (url: string, body: RequestInit['body']) =>
		fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.18.73.${++ipSeq}` },
			body,
			duplex: 'half',
		} as RequestInit);

	test.each(['/batch', config.MCP_PATH])('POST %s through a real listener', async (path) => {
		// The listener as src/index.ts configures it: its own refusal never reaches the handler.
		const server = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			maxRequestBodySize: serverBodyLimit(config.MAX_BODY_SIZE),
			fetch: (req) => handler(req),
		});
		try {
			const url = `http://127.0.0.1:${server.port}${path}`;
			const over = 'x'.repeat(config.MAX_BODY_SIZE + 1);
			const chunked = new Response(over).body as ReadableStream<Uint8Array>; // no Content-Length to judge by
			for (const body of [over, over.repeat(3), chunked]) {
				const res = await post(url, body);
				expect(res.status).toBe(413);
				expect(res.headers.get('content-type')).toBe('application/problem+json');
				expect(res.headers.get('access-control-allow-origin')).toBe(config.CORS_ORIGIN);
				expect(((await res.json()) as { type: string }).type).toEndWith('/request-too-large');
			}
			const fits = await post(url, 'x'.repeat(config.MAX_BODY_SIZE)); // read, and refused as not JSON
			expect([400, 406]).toContain(fits.status);
			await fits.text();
		} finally {
			await server.stop(true);
		}
	});
});

describe('RCZ-185: the RESPONSE race never answers POST /batch — its own deadline races do', () => {
	test('a body still arriving at the deadline is the ENVELOPE 504 (the body read is raced, not the response)', async () => {
		const saved = config.REQUEST_TIMEOUT_MS;
		config.REQUEST_TIMEOUT_MS = 100;
		// A body that opens and never ends: only the body read's own deadline race can answer.
		const neverEnds = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"queries":['));
			},
		});
		try {
			const started = Date.now();
			const res = await handler(
				new Request('http://localhost/batch', {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						'x-forwarded-for': `198.18.73.${++ipSeq}`,
					},
					body: neverEnds,
					duplex: 'half',
				} as RequestInit),
			);
			expect(res.status).toBe(504);
			expect(((await res.json()) as { status: number }).status).toBe(504);
			expect(Date.now() - started).toBeLessThan(2_000);
		} finally {
			config.REQUEST_TIMEOUT_MS = saved;
		}
	}, 5_000);

	test('a /batch run that outlives the deadline is not cut by the envelope race; a GET is', async () => {
		const saved = config.REQUEST_TIMEOUT_MS;
		config.REQUEST_TIMEOUT_MS = 30;
		const late = () =>
			new Promise<Response>((resolve) => setTimeout(() => resolve(new Response('ok')), 80));
		try {
			const batchRes = await raceWithTimeout(
				new Request('http://localhost/batch', { method: 'POST' }),
				late,
			);
			expect(await batchRes.text()).toBe('ok');
			// CONTROL: any other request is still raced
			const other = await raceWithTimeout(
				new Request(`http://localhost/${DB}/tables/src/records`),
				late,
			).catch((error: unknown) => error);
			expect(other).toBeInstanceOf(TimeoutError);
		} finally {
			config.REQUEST_TIMEOUT_MS = saved;
		}
	});
});

// RDA-422: content is charged as read, JSON framing is not, so results that each fitted could
// exceed the limit TOGETHER, and one 413 then replaced every one of them.
describe('RDA-422: a result that no longer fits the envelope is its own 413', () => {
	test('wide, short-valued rows: the overrunning query is refused inline, the others are answered', async () => {
		const queries = ['a', 'b', 'c'].map((id) => ({
			id,
			path: `/${DB}/tables/src/records`,
			params: { limit: 500, fields: 'section_id' },
		}));
		const alone = Buffer.byteLength(
			JSON.stringify(await executeBatch({ queries: queries.slice(0, 1) })),
			'utf8',
		);
		const limit = Math.floor(alone * 2.5);
		const { results } = await withRequestBudget(() => executeBatch({ queries }), 500, {
			rows: 20_000,
			bytes: limit,
		});
		expect(results.map((result) => result.status).sort()).toEqual([200, 200, 413]);
		expect(Buffer.byteLength(JSON.stringify({ results }), 'utf8')).toBeLessThan(limit + 1000);
	});
});
