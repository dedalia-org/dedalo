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
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import { PROBE_ALIAS } from '../src/db/result-probe';
import type { DbRow } from '../src/db/types';
import { estimateResultBytes } from '../src/security/request-budget';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0] as string;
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
		return params[0] === 'src'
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
		expect(operation).not.toContain("'413':");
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
