/**
 * TODO-106 — the Publication API v2 serves a DATE / DATETIME / TIMESTAMP column AS STORED, and a
 * zero or partial date never fails its row, list, batch sub-query or relation resolution.
 *
 * Before: Bun.sql (mariadb adapter) reads `1984-00-00` as an Invalid Date — no instant, no text
 * left — and db/pool.ts normalizeValues' `toISOString()` threw RangeError: every request that
 * selected the column (explicitly, or by omitting `fields`) answered 500. Dédalo's own diffusion
 * writes such values for every year-only / month-only date (parser_date formatDdDate: month ?? 0,
 * day ?? 0), so this hit ordinary heritage data, not corrupt rows.
 * Now: every row projection reads a temporal column as `CAST(… AS CHAR)` under its own name
 * (db/query-builder.ts projectedColumn) — `1984-00-00`, `1947-03-17`, `1947-03-17 10:11:12`.
 * Wire: WC-2026-12-07-publication-api-v2-dates-as-stored.
 *
 * Only the REAL driver produces an Invalid Date, so this gate runs against the lane's suite
 * MariaDB (requireSuiteMariadb), scratch tables `api_dt_*` in the zzd situation's first target
 * database, dropped after; the API runs in a SUBPROCESS from its own tree (never an engine import).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import { requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

const TARGET_DATABASE = zzdTargetDatabases()[0] as string;
const API_DIR = join(import.meta.dir, '..', '..', 'publication', 'server_api', 'v2');
const EVENTS = 'api_dt_events';
const IMAGE = 'api_dt_image';
const FILTERS = 'api_dt_filters';

/** RDA-440/559 — a filter on the FILTERS table → the section_ids MariaDB answers. */
const FILTER_CASES: Record<string, { query: string; ids: number[] }> = {
	years: { query: 'filter[fecha][gte]=1936&filter[fecha][lte]=1939', ids: [1, 2, 3] },
	afterYear: { query: 'filter[fecha][gt]=1938', ids: [4, 5] },
	beforeYear: { query: 'filter[fecha][lt]=1938', ids: [3] },
	months: { query: 'filter[fecha][gte]=1938-05&filter[fecha][lte]=1938-05', ids: [1] },
	partialYear: { query: 'filter[fecha]=1938-00-00', ids: [2] },
	datetimeYear: { query: 'filter[momento][gte]=1939&filter[momento][lte]=1939', ids: [3, 4] },
	datetimeDay: { query: 'filter[momento][lte]=1939-12-31', ids: [1, 3, 4] },
	timestampYear: { query: 'filter[creado][gte]=2020&filter[creado][lte]=2020', ids: [1] },
	numericText: { query: 'filter[date_in][gte]=-150&filter[date_in][lte]=100', ids: [1, 2] },
	isPublic: { query: 'filter[is_public]=true', ids: [1, 2] },
	notPublic: { query: 'filter[is_public]=false', ids: [3, 4, 5] },
};

const DRIVER = `
import { dispatch } from './src/router';
import { executeBatch } from './src/services/batch.service';
import { closePools } from './src/db/pool';
const db = process.env.DB_NAMES;
const get = async path => { const res = await dispatch('GET', '/' + db + path); return { status: res.status, body: await res.json() }; };
const out = {
  fields: await get('/tables/${EVENTS}/records?filter%5Bsection_id%5D=82&lang=lg-spa&fields=section_id,fecha'),
  list: await get('/tables/${EVENTS}/records?lang=lg-spa&sort=fecha&fields=section_id,fecha,fecha_fin,creado'),
  sortedDesc: await get('/tables/${EVENTS}/records?lang=lg-spa&sort=-fecha&fields=section_id'),
  dateFilter: await get('/tables/${EVENTS}/records?lang=lg-spa&filter%5Bfecha%5D%5Bgte%5D=1990-01-01&fields=section_id'),
  whole: await get('/tables/${IMAGE}/records/224?lang=lg-spa'),
  resolved: await get('/tables/${EVENTS}/records/51?lang=lg-spa&fields=section_id,documentos&resolve_relations=' + encodeURIComponent(JSON.stringify({ documentos: '${IMAGE}' }))),
  batch: await executeBatch({ queries: [
    { id: 'events', path: '/' + db + '/tables/${EVENTS}/records', params: { lang: 'lg-spa' } },
    { id: 'image', path: '/' + db + '/tables/${IMAGE}/records/160', params: { lang: 'lg-spa' } },
  ] }),
  filters: {},
};
for (const [name, query] of Object.entries(${JSON.stringify(Object.fromEntries(Object.entries(FILTER_CASES).map(([name, { query }]) => [name, query])))}))
  out.filters[name] = await get('/tables/${FILTERS}/records?fields=section_id&' + encodeURI(query));
console.log(JSON.stringify(out));
await closePools();
`;

/** One published row: the columns its probe asked for. */
interface Row extends Record<string, unknown> {
	section_id: number;
}

/** A row whose `documentos` relation was resolved into the image rows. */
interface ResolvedRow extends Row {
	documentos: { section_id: number; dating: string }[];
}

/** An endpoint's answer: the HTTP status and its JSON body. */
interface Answer<Data> {
	status: number;
	body: { data: Data };
}

/** One batch sub-query's result. */
interface BatchResult {
	id: string;
	status: number;
	data: { data: Row[] };
}

/** What DRIVER prints: one answer per probe, and the batch. */
interface DriverOut {
	fields: Answer<Row[]>;
	list: Answer<Row[]>;
	sortedDesc: Answer<Row[]>;
	dateFilter: Answer<Row[]>;
	whole: Answer<Row[]>;
	resolved: Answer<ResolvedRow[]>;
	batch: { results: BatchResult[] };
	filters: Record<string, Answer<Row[]>>;
}

async function runDriver(): Promise<DriverOut> {
	const child = Bun.spawn([process.execPath, '-e', DRIVER], {
		cwd: API_DIR,
		env: {
			...process.env,
			DB_SOCKET: readEnv('DEDALO_DIFFUSION_DB_SOCKET') ?? '',
			DB_HOST: '',
			DB_USER: readEnv('DEDALO_DIFFUSION_DB_USER') ?? '',
			DB_PASSWORD: readEnv('DEDALO_DIFFUSION_DB_PASSWORD') ?? '',
			DB_NAMES: TARGET_DATABASE,
			DB_STATEMENT_TIMEOUT_MS: '0',
			MCP_ENABLED: 'false',
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.trim().split('\n').pop() ?? '';
	if (code !== 0 || !line.startsWith('{'))
		throw new Error(`driver exited ${code}: ${stderr.slice(-2000)} ${stdout.slice(-500)}`);
	return JSON.parse(line) as DriverOut;
}

async function dropTables(): Promise<void> {
	const pool = getTargetPool(TARGET_DATABASE);
	for (const table of [EVENTS, IMAGE, FILTERS])
		await pool.unsafe(`DROP TABLE IF EXISTS \`${table}\``, []);
}

/** Zero / partial dates need a permissive sql_mode for THIS statement only (no session state left). */
const permissive = (sql: string) => `SET STATEMENT sql_mode='' FOR ${sql}`;

let out: DriverOut;

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, [TARGET_DATABASE]);
	if (!existsSync(join(API_DIR, 'node_modules')))
		throw new Error(
			'publication/server_api/v2 has no node_modules — install it: bun install --frozen-lockfile --cwd publication/server_api/v2',
		);
	await dropTables();
	const pool = getTargetPool(TARGET_DATABASE);
	await pool.unsafe(
		`CREATE TABLE \`${EVENTS}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, titulo VARCHAR(255), fecha DATE, fecha_fin DATETIME, creado TIMESTAMP NULL DEFAULT NULL, documentos TEXT, PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	await pool.unsafe(
		permissive(`INSERT INTO \`${EVENTS}\` VALUES
			(51, 'lg-spa', 'a', '1984-00-00', '2011-00-00 00:00:00', '0000-00-00 00:00:00', '["224","223","160","161"]'),
			(82, 'lg-spa', 'b', '2017-00-00', NULL, NULL, NULL),
			(77, 'lg-spa', 'c', '1947-03-17', '1947-03-17 10:11:12', '2020-05-06 07:08:09', NULL),
			(76, 'lg-spa', 'd', '1984-05-00', NULL, NULL, NULL),
			(75, 'lg-spa', 'e', '0000-00-00', '0000-00-00 00:00:00', NULL, NULL),
			(84, 'lg-spa', 'f', NULL, NULL, NULL, NULL)`),
		[],
	);
	await pool.unsafe(
		`CREATE TABLE \`${IMAGE}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, title VARCHAR(255), dating DATE, PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	await pool.unsafe(
		permissive(`INSERT INTO \`${IMAGE}\` VALUES
			(224, 'lg-spa', 'i224', '1984-00-00'), (223, 'lg-spa', 'i223', '1984-00-00'),
			(160, 'lg-spa', 'i160', '2011-00-00'), (161, 'lg-spa', 'i161', '1999-12-31')`),
		[],
	);
	await pool.unsafe(
		`CREATE TABLE \`${FILTERS}\` (section_id INT NOT NULL PRIMARY KEY, fecha DATE, momento DATETIME, creado TIMESTAMP NULL DEFAULT NULL, date_in TEXT, is_public TINYINT(1)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	await pool.unsafe(
		permissive(`INSERT INTO \`${FILTERS}\` VALUES
			(1, '1938-05-01', '1938-05-01 10:00:00', '2020-05-06 07:08:09', '-150', 1),
			(2, '1938-00-00', NULL, NULL, '100', 1),
			(3, '1936-00-00', '1939-00-00 00:00:00', '2021-01-01 00:00:00', 's. III a.C.', 0),
			(4, '1940-01-01', '1939-12-31 18:30:00', NULL, 'unknown', 0),
			(5, '1945-12-31', '1940-01-01 00:00:00', NULL, NULL, 0)`),
		[],
	);
	out = await runDriver();
}, 120_000);

afterAll(async () => {
	await dropTables();
}, 60_000);

describe('TODO-106 — Publication API v2 serves temporal columns as stored', () => {
	// `fields` adds `lang` on a table that has it (RDA-821).
	test('an explicitly selected partial date answers 200 with its stored text', () => {
		expect(out.fields.status).toBe(200);
		expect(out.fields.body.data).toEqual([{ section_id: 82, fecha: '2017-00-00', lang: 'lg-spa' }]);
	});

	test('a mixed list: every shape served as stored (DATE, DATETIME, TIMESTAMP, zero, NULL), ordered by the stored column', () => {
		expect(out.list.status).toBe(200);
		expect(out.list.body.data).toEqual([
			{ section_id: 84, fecha: null, fecha_fin: null, creado: null, lang: 'lg-spa' },
			{
				section_id: 75,
				fecha: '0000-00-00',
				fecha_fin: '0000-00-00 00:00:00',
				creado: null,
				lang: 'lg-spa',
			},
			{
				section_id: 77,
				fecha: '1947-03-17',
				fecha_fin: '1947-03-17 10:11:12',
				creado: '2020-05-06 07:08:09',
				lang: 'lg-spa',
			},
			{
				section_id: 51,
				fecha: '1984-00-00',
				fecha_fin: '2011-00-00 00:00:00',
				creado: '0000-00-00 00:00:00',
				lang: 'lg-spa',
			},
			{ section_id: 76, fecha: '1984-05-00', fecha_fin: null, creado: null, lang: 'lg-spa' },
			{ section_id: 82, fecha: '2017-00-00', fecha_fin: null, creado: null, lang: 'lg-spa' },
		]);
		expect(out.sortedDesc.body.data.map((row) => row.section_id)).toEqual([82, 76, 51, 77, 75, 84]);
	});

	test('a filter on a date column still compares the stored DATE', () => {
		expect(out.dateFilter.status).toBe(200);
		expect(out.dateFilter.body.data.map((row) => row.section_id).sort()).toEqual([82]);
	});

	test.each(Object.entries(FILTER_CASES))(
		'a filter is read by the type of its column: %s',
		(name, { ids }) => {
			const answer = out.filters[name];
			expect(answer?.status).toBe(200);
			expect(answer?.body.data.map((row) => row.section_id)).toEqual(ids);
		},
	);

	test('no `fields` (the whole row) answers 200', () => {
		expect(out.whole.status).toBe(200);
		expect(out.whole.body.data).toEqual([
			{ section_id: 224, lang: 'lg-spa', title: 'i224', dating: '1984-00-00' },
		]);
	});

	test('relation resolution over rows with partial dates resolves objects, in stored order', () => {
		expect(out.resolved.status).toBe(200);
		const docs = out.resolved.body.data[0]?.documentos ?? [];
		expect(docs.map((row) => row.section_id)).toEqual([224, 223, 160, 161]);
		expect(docs.map((row) => row.dating)).toEqual([
			'1984-00-00',
			'1984-00-00',
			'2011-00-00',
			'1999-12-31',
		]);
	});

	test('batch over rows with partial dates: every sub-query 200', () => {
		const byId = Object.fromEntries(out.batch.results.map((result) => [result.id, result]));
		expect(byId.events?.status).toBe(200);
		expect(byId.events?.data.data).toHaveLength(6);
		expect(byId.image?.status).toBe(200);
		expect(byId.image?.data.data[0]?.dating).toBe('2011-00-00');
	});
});
