/**
 * RCY-107 — every self-reference the API emits carries BASE_PATH, however the request arrived.
 *
 * The shipped Apache/nginx samples mount the API with a PREFIX-STRIPPING proxy (`ProxyPass
 * …/v2/ http://127.0.0.1:3100/`), so Bun sees `/dedalo_web/tables/…` without the prefix. The
 * pagination `Link` (rel=next/prev) and the RFC 9457 `instance` were built from that request
 * path: every next page pointed outside the API mount. They are now BASE_PATH + the route path
 * (utils/base-path publicPath), the rule discovery and docs already followed.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { handler } from '../src/app';
import { config, dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { invalidateSchemaCache } from '../src/services/schema.service';
import { publicPath } from '../src/utils/base-path';
import { buildLinkHeader } from '../src/utils/links';

const DB = dbNames[0] as string;
const BASE = '/publication/server_api/v2';

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return params[0] === 'pages' ? [{ COLUMN_NAME: 'section_id', DATA_TYPE: 'int' }] : [];
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	const [limit, offset] = params.slice(-2).map(Number);
	return Array.from({ length: 30 }, (_, i) => ({ section_id: i + 1 })).slice(
		offset,
		offset + limit,
	) as DbRow[];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => {
	__setTestDbExecute(null);
	invalidateSchemaCache();
});

describe('RCY-107: outbound self-links are BASE_PATH + route path', () => {
	test('publicPath: a prefix-less request path gains the prefix; a prefixed one keeps exactly one', () => {
		expect(publicPath('/db/tables/t/records', BASE)).toBe(`${BASE}/db/tables/t/records`);
		expect(publicPath(`${BASE}/db/tables/t/records`, BASE)).toBe(`${BASE}/db/tables/t/records`);
		expect(publicPath(BASE, BASE)).toBe(`${BASE}/`);
		expect(publicPath('/db/tables/t/records', '')).toBe('/db/tables/t/records');
	});

	test('buildLinkHeader: behind a prefix-stripping proxy, next and prev keep BASE_PATH', () => {
		const stripped = new URL(
			'http://127.0.0.1:3100/dedalo_web/tables/interview/records?limit=100&offset=100',
		);
		const link = buildLinkHeader(stripped, 100, 100, 100, undefined, BASE) ?? '';
		expect(link).toContain(
			`<${BASE}/dedalo_web/tables/interview/records?limit=100&offset=200>; rel="next"`,
		);
		expect(link).toContain(
			`<${BASE}/dedalo_web/tables/interview/records?limit=100&offset=0>; rel="prev"`,
		);
	});

	test('through the chain: a prefix-less request answers Link and problem instance under BASE_PATH', async () => {
		// An explicit, non-default mount, asserted as a LITERAL: built from config.BASE_PATH the
		// expectation would equal the raw request path under `BASE_PATH=` and could not fail
		// with publicPath reverted to identity (review 2026-12-11).
		const MOUNT = '/zz_mount/api';
		const saved = config.BASE_PATH;
		config.BASE_PATH = MOUNT;
		try {
			const headers = { 'x-forwarded-for': '198.18.107.1' };
			const page = await handler(
				new Request(`http://127.0.0.1:3100/${DB}/tables/pages/records?limit=10`, { headers }),
			);
			expect(page.status).toBe(200);
			expect(page.headers.get('link')).toContain(`</zz_mount/api/${DB}/tables/pages/records?`);

			const missing = await handler(
				new Request(`http://127.0.0.1:3100/${DB}/tables/nosuch/records`, { headers }),
			);
			const problem = (await missing.json()) as { instance: string };
			expect(problem.instance).toBe(`/zz_mount/api/${DB}/tables/nosuch/records`);
		} finally {
			config.BASE_PATH = saved;
		}
	});
});

describe('RCY-107 docs (RCZ-186): every documented problem `instance` carries the default mount', () => {
	// The wire answers `instance` under BASE_PATH (publicPath); an example without it documents a
	// shape the server cannot emit on a default install. Every example the package serves
	// (openapi.yaml) or ships (README, the manual's v2 pages) is read, YAML and JSON spellings.
	const DEFAULT_MOUNT = '/publication/server_api/v2/';
	const manual = `${import.meta.dir}/../../../../docs/diffusion/publication_api/v2`;
	const sources = [
		`${import.meta.dir}/../src/docs/openapi.yaml`,
		`${import.meta.dir}/../README.md`,
		...readdirSync(manual)
			.filter((name) => name.endsWith('.md'))
			.map((name) => `${manual}/${name}`),
	];
	const examples = sources.flatMap((file) =>
		[
			...readFileSync(file, 'utf8').matchAll(
				/"instance":\s*"([^"]*)"|instance:\s*'?([^\s'{][^\s']*)/g,
			),
		].map((match) => ({ file, value: (match[1] ?? match[2]) as string })),
	);

	test('each example starts with the default BASE_PATH', () => {
		expect(examples.length).toBeGreaterThanOrEqual(20); // floor: the census found the examples
		const unmounted = examples.filter(({ value }) => !value.startsWith(DEFAULT_MOUNT));
		expect(unmounted.map(({ file, value }) => `${file.split('/').at(-1)}: ${value}`)).toEqual([]);
	});
});
