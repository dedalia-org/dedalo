/**
 * TODO-109 — relation resolution is LOUD OR DROPPED, never silent-raw.
 *
 * THE BUG. Every non-stop catch in resolve.service.ts swallowed the failure ("resolution is
 * decoration"): a target read that failed (a driver error, the TODO-106 date value) answered
 * 200 with the cell left as its raw id array — cacheable, indistinguishable from data. And a
 * misspelled target table was a silent no-op.
 *
 * The contract the gate pins (resolve.service.ts header, rules 1-7): a caller-named table that
 * does not exist → 400 before any resolution read; a data-named one → dropped; a missing row →
 * dropped in place; a failed read on an existing table → 500 relation-resolution-failed with
 * `relation:{path,target}`; a request stop passes through; shape stays shape.
 *
 * The seam plays the gate's OWN tables (zz_rf_*: the schema cache is process-wide).
 */
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from 'bun:test';
import { readFileSync } from 'node:fs';
import { handler } from '../src/app';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import {
	BudgetExceededError,
	NotFoundError,
	PROBLEM_TYPE_BASE,
	RelationResolutionError,
	TimeoutError,
	ValidationError,
} from '../src/errors';
import { handleToolCall } from '../src/mcp/tools';
import { handleError } from '../src/middleware/error-handler';
import { executeBatch } from '../src/services/batch.service';
import { resolveInverseRelations, resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];
const SRC = 'zz_rf_src';
const IMAGE = 'zz_rf_image';
const EVENTS = 'zz_rf_events';
const LINKS = 'zz_rf_links';
const HOPS = 'zz_rf_hops';
const autoLink = (table: string, id: number) => JSON.stringify({ table, section_id: id });

const TABLES: Record<string, Record<string, unknown>[]> = {
	[SRC]: [{ section_id: 1, lang: 'lg-eng', documentos: '[7]', eventos: '[2]', dd_relations: null }],
	[IMAGE]: [7, 8].map((id) => ({ section_id: id, lang: 'lg-eng', title: `img${id}` })),
	[EVENTS]: [2, 3].map((id) => ({ section_id: id, lang: 'lg-eng', documentos: '[8,7]' })),
	[LINKS]: [{ section_id: 1, lang: 'lg-eng', link: autoLink(IMAGE, 7), hops: '[2]' }],
	[HOPS]: [{ section_id: 2, lang: 'lg-eng', link: autoLink(IMAGE, 8) }],
};

/** Tables whose ROW reads fail with `failure()`; the schema lookup still sees them. */
let failing = new Map<string, () => unknown>();
let dataReads: string[] = [];
const PUBLICATION_MAP = { zztipo1: IMAGE, zztipo2: 'zz_rf_unpublished' };
/** The seam's `publication_schema` dd_relations; null = the table holds no row. */
let publicationMap: Record<string, string> | null = PUBLICATION_MAP;

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return Object.keys(TABLES[String(params[0])]?.[0] ?? {}).map((name) => ({
			COLUMN_NAME: name,
			DATA_TYPE: 'varchar',
		}));
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	const table = /FROM `(\w+)`/.exec(sql)?.[1] ?? '';
	if (table === 'publication_schema') {
		if (!publicationMap) return [];
		return [{ data: JSON.stringify({ dd_relations: publicationMap }) }];
	}
	if (sql.includes('COUNT(')) return [{ total: TABLES[table]?.length ?? 0 }] as DbRow[];
	dataReads.push(table);
	const failure = failing.get(table);
	if (failure) throw failure();
	const inList = /`section_id` IN \(([?,]+)\)/.exec(sql);
	// Copies: the read path parses and resolves rows in place, a shared row would leak between tests.
	const rows = structuredClone(TABLES[table] ?? []);
	if (!inList) return rows as DbRow[];
	const ids = params.slice(0, inList[1].split(',').length);
	return rows.filter((row) => ids.includes(row.section_id)) as DbRow[];
}

/** What a driver error looks like: text a stranger must never read. */
const driverError = () => new Error("Incorrect DATE value: '1907-00-00' SELECT secret FROM users");

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
beforeEach(() => {
	failing = new Map();
	dataReads = [];
});
afterEach(() => invalidateSchemaCache());

type Row = Record<string, unknown>;
const ids = (cell: unknown) => (cell as Row[]).map((row) => row.section_id);
const src = () => [{ section_id: 1, documentos: '[7]', eventos: '[2]' }];

async function rejection(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
	} catch (error) {
		return error;
	}
	throw new Error('expected a rejection');
}

describe('rule 4 — a failed read on an existing table fails the request (500)', () => {
	test('forward: the TODO-106 stand-in rejects, the raw ids are never returned', async () => {
		failing.set(IMAGE, driverError);
		const thrown = await rejection(() =>
			resolveRelations(DB, src(), JSON.stringify({ documentos: IMAGE }), []),
		);
		expect(thrown).toBeInstanceOf(RelationResolutionError);
		const error = thrown as RelationResolutionError;
		expect(error.status).toBe(500);
		expect(error.type).toBe(`${PROBLEM_TYPE_BASE}relation-resolution-failed`);
		expect(error.extensions).toEqual({ relation: { path: 'documentos', target: IMAGE } });
		expect(error.detail).toBe(`Could not resolve "documentos" → "${IMAGE}"`);
		expect((error.cause as Error).message).toContain('1907-00-00');
	});

	test('nested: the innermost path wins (a.b)', async () => {
		failing.set(IMAGE, driverError);
		const thrown = await rejection(() =>
			resolveRelations(
				DB,
				src(),
				JSON.stringify({ eventos: EVENTS, 'eventos.documentos': IMAGE }),
				[],
			),
		);
		expect((thrown as RelationResolutionError).extensions).toEqual({
			relation: { path: 'eventos.documentos', target: IMAGE },
		});
	});

	// The table was proven to exist, then its read says no such table / unknown column (a
	// republication mid-request): still a 500, never the raw ids.
	test.each([1146, 1054])('errno %d on an existing table', async (errno) => {
		failing.set(IMAGE, () => Object.assign(new Error(`errno ${errno}`), { errno }));
		const thrown = await rejection(() =>
			resolveRelations(DB, src(), JSON.stringify({ documentos: IMAGE }), []),
		);
		expect(thrown).toBeInstanceOf(RelationResolutionError);
		expect((thrown as RelationResolutionError).extensions).toEqual({
			relation: { path: 'documentos', target: IMAGE },
		});

		const inverse = await rejection(() =>
			resolveInverseRelations(
				DB,
				[
					{
						section_id: 1,
						dd_relations: JSON.stringify([{ section_tipo: 'zztipo1', section_id: 7 }]),
					},
				],
				JSON.stringify({ zztipo1: IMAGE }),
			),
		);
		expect((inverse as RelationResolutionError).extensions).toEqual({
			relation: { path: 'dd_relations', target: IMAGE },
		});
	});

	test('a NotFoundError mid-resolution is a 500, never a 404 about the URL', async () => {
		// The table was proven to exist, then vanished (republication) before its read.
		const gone = new NotFoundError(`Unknown table: ${IMAGE}`);
		failing.set(IMAGE, () => gone);
		const error = (await rejection(() =>
			resolveRelations(DB, src(), JSON.stringify({ documentos: IMAGE }), []),
		)) as RelationResolutionError;
		expect(error).toBeInstanceOf(RelationResolutionError);
		expect(error.status).toBe(500);
		expect(error.cause).toBe(gone);
	});
});

describe('rule 1 — a caller-named table that does not exist is a 400, before any data statement', () => {
	test.each([
		['explicit target', { documentos: 'zz_rf_nosuch' }],
		['table.column target', { documentos: 'zz_rf_nosuch.term_id' }],
		['implicit dotted prefix', { 'zz_rf_nosuch.documentos': IMAGE }],
		['nested target', { eventos: EVENTS, 'eventos.documentos': 'zz_rf_nosuch' }],
	])('%s', async (_kind, map) => {
		const thrown = await rejection(() => resolveRelations(DB, src(), JSON.stringify(map), []));
		expect(thrown).toBeInstanceOf(ValidationError);
		expect((thrown as ValidationError).detail).toBe(
			'resolve_relations target table "zz_rf_nosuch" does not exist',
		);
		expect(dataReads).toEqual([]);
	});

	test('inverse, explicit map', async () => {
		const thrown = await rejection(() =>
			resolveInverseRelations(
				DB,
				[{ section_id: 1, dd_relations: '[]' }],
				JSON.stringify({ zztipo1: 'zz_rf_nosuch' }),
			),
		);
		expect(thrown).toBeInstanceOf(ValidationError);
		expect(dataReads).toEqual([]);
	});
});

describe('auto through the real read path — cells arrive already parsed (parseJsonStrings)', () => {
	const get = (map: Record<string, string>) =>
		handler(
			new Request(
				`http://localhost/${DB}/tables/${LINKS}/records/1?resolve_relations=${encodeURIComponent(JSON.stringify(map))}`,
				{ headers: { 'x-forwarded-for': '198.18.9.2' } },
			),
		);
	const record = async (res: Response) => {
		expect(res.status).toBe(200);
		return ((await res.json()) as { data: Row[] }).data[0];
	};

	test('top level: a parsed {table, section_id} link resolves', async () => {
		const row = await record(await get({ link: 'auto' }));
		expect(ids(row.link)).toEqual([7]);
	});

	test("nested: a fetched row's parsed link resolves", async () => {
		const row = await record(await get({ hops: HOPS, 'hops.link': 'auto' }));
		expect(ids(((row.hops as Row[])[0] as Row).link)).toEqual([8]);
	});

	test('nested auto failure names the full path a.b (TODO-109)', async () => {
		failing.set(IMAGE, driverError);
		const thrown = await rejection(() =>
			resolveRelations(
				DB,
				[{ section_id: 1, hops: '[2]' }],
				JSON.stringify({ hops: HOPS, 'hops.link': 'auto' }),
				[],
			),
		);
		expect((thrown as RelationResolutionError).extensions).toEqual({
			relation: { path: 'hops.link', target: `auto:${IMAGE}` },
		});
	});

	test('a parsed link keeps the guards: non-identifier table / non-integer id stay as they were', async () => {
		const bad = { table: 'no such; table', section_id: 7 };
		const frac = { table: IMAGE, section_id: 7.5 };
		const rows = await resolveRelations(
			DB,
			[
				{ section_id: 1, link: bad },
				{ section_id: 2, link: frac },
			],
			'{"link":"auto"}',
			[],
		);
		expect(rows[0].link).toEqual(bad);
		expect(rows[1].link).toEqual(frac);
	});
});

describe('rules 2/3 — what the DATA names but was not published is dropped', () => {
	test('a missing row drops in place, order kept; all missing → []', async () => {
		const rows = await resolveRelations(
			DB,
			[
				{ section_id: 1, documentos: '[8,99,7]' },
				{ section_id: 2, documentos: '[98,99]' },
			],
			JSON.stringify({ documentos: IMAGE }),
			[],
		);
		expect(ids(rows[0].documentos)).toEqual([8, 7]);
		expect(rows[1].documentos).toEqual([]);
	});

	test('auto: unpublished table → []; failing read → 500 auto:<t>; non-identifier name → shape', async () => {
		const link = (table: string) => JSON.stringify({ table, section_id: 7 });
		const bad = link('no such; table');
		const rows = await resolveRelations(
			DB,
			[
				{ section_id: 1, link: link('zz_rf_unpublished') },
				{ section_id: 2, link: bad },
				{ section_id: 3, link: link(IMAGE) },
			],
			'{"link":"auto"}',
			[],
		);
		expect(rows[0].link).toEqual([]);
		expect(rows[1].link).toBe(bad);
		expect(ids(rows[2].link)).toEqual([7]);

		failing.set(IMAGE, driverError);
		const thrown = await rejection(() =>
			resolveRelations(DB, [{ section_id: 3, link: link(IMAGE) }], '{"link":"auto"}', []),
		);
		expect((thrown as RelationResolutionError).extensions).toEqual({
			relation: { path: 'link', target: `auto:${IMAGE}` },
		});
	});

	test('inverse `true`: an unpublished table drops its locator, an unmapped tipo is skipped; a failing read → 500', async () => {
		// The publication map is cached 30 s process-wide: step past any entry another file left,
		// and evict this gate's own on the way out (an expired entry is dropped when read, and an
		// empty answer is never cached) so no later file inherits it.
		const now = Date.now();
		setSystemTime(new Date(now + 10 * 60_000));
		try {
			const cell = JSON.stringify([
				{ section_tipo: 'zztipo2', section_id: 7 },
				{ section_tipo: 'zztipo1', section_id: 7 },
				{ section_tipo: 'unmapped', section_id: 7 },
			]);
			const [row] = await resolveInverseRelations(
				DB,
				[{ section_id: 1, dd_relations: cell }],
				true,
			);
			expect(ids(row.dd_relations)).toEqual([7]);
			expect(dataReads).toEqual([IMAGE]); // the unpublished table is never read

			failing.set(IMAGE, driverError);
			const thrown = await rejection(() =>
				resolveInverseRelations(DB, [{ section_id: 1, dd_relations: cell }], true),
			);
			expect((thrown as RelationResolutionError).extensions).toEqual({
				relation: { path: 'dd_relations', target: IMAGE },
			});

			// A publication_schema value that is not an identifier: a corrupt publication, 500.
			failing.delete(IMAGE);
			publicationMap = { zztipo3: 'bad name;' };
			setSystemTime(new Date(now + 15 * 60_000)); // past the cached map
			const corrupt = await rejection(() =>
				resolveInverseRelations(
					DB,
					[
						{
							section_id: 1,
							dd_relations: JSON.stringify([{ section_tipo: 'zztipo3', section_id: 7 }]),
						},
					],
					true,
				),
			);
			expect(corrupt).toBeInstanceOf(RelationResolutionError);
			expect((corrupt as RelationResolutionError).extensions).toEqual({
				relation: { path: 'dd_relations', target: 'bad name;' },
			});
		} finally {
			setSystemTime(new Date(now + 20 * 60_000));
			publicationMap = null;
			await rejection(() => resolveInverseRelations(DB, [], true));
			publicationMap = PUBLICATION_MAP;
			setSystemTime();
		}
	});
});

describe('rule 5 — a request stop passes through unwrapped', () => {
	test.each([
		['TimeoutError (504)', () => new TimeoutError()],
		['BudgetExceededError (429)', () => new BudgetExceededError('spent')],
	])('%s', async (_kind, stop) => {
		failing.set(IMAGE, stop);
		const thrown = await rejection(() =>
			resolveRelations(DB, src(), JSON.stringify({ documentos: IMAGE }), []),
		);
		expect(thrown).not.toBeInstanceOf(RelationResolutionError);
		expect((thrown as Error).constructor).toBe(stop().constructor);
	});
});

describe('the wire — HTTP, batch, MCP', () => {
	test('handleError: problem type, constant detail, no driver text', async () => {
		const res = handleError(
			new RelationResolutionError('documentos', IMAGE, driverError()),
			new Request('http://localhost/x'),
		);
		expect(res.status).toBe(500);
		const text = await res.text();
		const body = JSON.parse(text);
		expect(body.type).toBe(`${PROBLEM_TYPE_BASE}relation-resolution-failed`);
		expect(body.title).toBe('Relation Resolution Failed');
		expect(body.relation).toEqual({ path: 'documentos', target: IMAGE });
		expect(text).not.toContain('1907');
		expect(text).not.toContain('secret');
	});

	test('a GET answers 500, not cacheable: no ETag, no public Cache-Control', async () => {
		failing.set(IMAGE, driverError);
		const res = await handler(
			new Request(
				`http://localhost/${DB}/tables/${SRC}/records/1?resolve_relations=${encodeURIComponent(JSON.stringify({ documentos: IMAGE }))}`,
				{ headers: { 'x-forwarded-for': '198.18.9.1' } },
			),
		);
		expect(res.status).toBe(500);
		const text = await res.text();
		expect(JSON.parse(text).type).toBe(`${PROBLEM_TYPE_BASE}relation-resolution-failed`);
		expect(text).not.toContain('1907');
		expect(res.headers.get('ETag')).toBeNull();
		expect(res.headers.get('Cache-Control') ?? '').not.toContain('public');
	});

	test('batch: the failing sub-query is a 500 problem, its sibling still 200', async () => {
		failing.set(IMAGE, driverError);
		const result = await executeBatch({
			queries: [
				{
					id: 'bad',
					path: `/${DB}/tables/${SRC}/records/1`,
					params: { resolve_relations: JSON.stringify({ documentos: IMAGE }) },
				},
				{ id: 'ok', path: `/${DB}/tables/${SRC}/records/1` },
			],
		});
		const [bad, ok] = result.results;
		expect(bad.status).toBe(500);
		expect((bad.problem as { type: string }).type).toBe(
			`${PROBLEM_TYPE_BASE}relation-resolution-failed`,
		);
		expect(ok.status).toBe(200);
	});

	test('MCP get_record: an error result naming the relation', async () => {
		failing.set(IMAGE, driverError);
		const result = await handleToolCall('get_record', {
			db: DB,
			table: SRC,
			section_id: 1,
			resolve_relations: JSON.stringify({ documentos: IMAGE }),
		});
		expect(result.content[0]?.text).toBe(`Error: Could not resolve "documentos" → "${IMAGE}"`);
	});
});

describe('ratchet — no catch in resolve.service.ts swallows a read failure', () => {
	// A catch either ENDS in an unconditional throw (its last direct statement) with no
	// `return`/`continue`/`break` anywhere in its body (a conditional swallow before the throw),
	// or guards a PARSE site listed here — shape, contract rule 6. A promise `.catch(` is never
	// allowed. A new swallowing catch fails this gate.
	const PARSE_SITES = [
		'const parsed: unknown = JSON.parse(cellValue);', // relationEntriesOf
		'parsed = JSON.parse(cellValue);', // autoLinkOf
		'validateTableName(table);', // autoLinkOf: a stored name that is not an identifier
		'locators = JSON.parse(cellValue);', // inverse cell
		'loc = JSON.parse(locator);', // inverse locator
	];

	test('every catch rethrows or is a listed parse site, each listed site exactly once', () => {
		const lines = readFileSync(
			new URL('../src/services/resolve.service.ts', import.meta.url),
			'utf8',
		).split('\n');
		const code = (line: string) =>
			line.trim() !== '' && !line.trim().startsWith('//') && !line.trim().startsWith('*');
		expect(lines.filter((line) => code(line) && /\.catch\(/.test(line))).toEqual([]);
		const swallowing: string[] = [];
		let catches = 0;
		lines.forEach((line, i) => {
			const m = /^(\s*)\} catch\b/.exec(line);
			if (!m) return;
			catches++;
			const indent = m[1];
			let start = i - 1;
			while (start >= 0 && lines[start] !== `${indent}try {`) start--;
			const tryFirst =
				lines
					.slice(start + 1, i)
					.find(code)
					?.trim() ?? '';
			let end = i + 1;
			while (end < lines.length && lines[end] !== `${indent}}`) end++;
			const body = lines.slice(i + 1, end).filter(code);
			const direct = body.filter(
				(l) => l.startsWith(`${indent}  `) && !l.startsWith(`${indent}   `),
			);
			const escapes = body.some((l) => /\b(return|continue|break)\b/.test(l));
			if (!escapes && direct.at(-1)?.trim().startsWith('throw ')) return;
			swallowing.push(tryFirst);
		});
		expect(catches).toBeGreaterThan(PARSE_SITES.length);
		expect(swallowing.sort()).toEqual([...PARSE_SITES].sort());
	});
});
