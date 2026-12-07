/**
 * The SIZE bounds of one request, driven through the real middleware chain (src/app.ts):
 *
 *   RCX-115 — a `table.column` resolve target must be a record key (unique index), every
 *             resolve statement carries a row LIMIT, and the rows it returns are charged.
 *   RCX-118 — every result set is charged (rows + estimated bytes) at the one chokepoint
 *             (db/pool.ts) against ONE per-request budget, shared by a /batch envelope; past
 *             it the request is a 413 problem, before the body is serialised.
 *
 * The seam below plays a published table `big` of BIG_ROWS rows. It honours the statement's
 * own `LIMIT n`, as MariaDB does — so an un-LIMITed statement returns the whole table and the
 * gate sees exactly what production would have materialised.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { config, dbNames } from '../src/config';
import {
	MAX_RESOLVE_ROWS,
	MAX_RESOLVE_ROWS_PER_ID,
	MAX_RESULT_BYTES_PER_REQUEST,
	MAX_ROWS_PER_REQUEST,
} from '../src/constants';
import { __setTestDbExecute, dbExecute } from '../src/db/pool';
import { PROBE_ALIAS } from '../src/db/result-probe';
import type { DbRow } from '../src/db/types';
import { isRequestStop, NotFoundError, ResponseTooLargeError } from '../src/errors';
import {
	chargeResult,
	currentResultSpent,
	estimateResultBytes,
	withRequestBudget,
} from '../src/security/request-budget';
import { resolveRelations } from '../src/services/resolve.service';
import { columnIsRecordKey, invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];
const BIG_ROWS = 5000;
// One string, referenced by every row: the estimate counts it per cell, the heap holds it once.
const TRANSCRIPTION = 'x'.repeat(40_000);

const bigRows = Array.from({ length: BIG_ROWS }, (_, i) => ({
	section_id: i + 1,
	lang: 'lg-eng',
	flag: i % 2, // a published boolean: TINYINT(1)
	term_key: 100_000 + i + 1, // carries a UNIQUE index
	title: `row ${i + 1}`,
}));

const srcRows = Array.from({ length: 1000 }, (_, i) => ({
	section_id: i + 1,
	lang: 'lg-eng',
	rel: JSON.stringify([0, 1]),
	transcription: TRANSCRIPTION,
}));

const COLUMNS_OF: Record<string, string[]> = {
	big: ['section_id', 'lang', 'flag', 'term_key', 'title'],
	src: ['section_id', 'lang', 'rel', 'transcription'],
};

/** The read of `src` rows the chokepoint tests send (its projection: every column). */
const SRC_READ = { columns: COLUMNS_OF.src as string[] };

const statements: string[] = [];

function withLimit<T>(sql: string, rows: T[], params: unknown[]): T[] {
	const literal = /LIMIT (\d+)\s*$/.exec(sql);
	if (literal) return rows.slice(0, Number(literal[1]));
	if (/LIMIT \? OFFSET \?/.test(sql)) {
		const [limit, offset] = params.slice(-2).map(Number);
		return rows.slice(offset, offset + limit);
	}
	return rows;
}

/** Honour a column list the way MariaDB does: only the projected columns come back. */
function project(sql: string, rows: Record<string, unknown>[]): Record<string, unknown>[] {
	const list = /^SELECT (.+?) FROM/.exec(sql.trim())?.[1] ?? '*';
	if (list.trim() === '*') return rows;
	const names = [...list.matchAll(/`(\w+)`/g)].map((match) => match[1]);
	return rows.map((row) => Object.fromEntries(names.map((name) => [name, row[name]])));
}

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	statements.push(sql);
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return (COLUMNS_OF[String(params[0])] ?? []).map((name) => ({
			COLUMN_NAME: name,
			DATA_TYPE: 'varchar',
		}));
	}
	if (sql.includes('INFORMATION_SCHEMA.STATISTICS')) {
		if (params[0] !== 'big') return [];
		return [
			{ INDEX_NAME: 'PRIMARY', COLUMN_NAME: 'section_id' },
			{ INDEX_NAME: 'PRIMARY', COLUMN_NAME: 'lang' },
			{ INDEX_NAME: 'uq_term', COLUMN_NAME: 'term_key' },
		];
	}
	// A table the seam does not hold answers as MariaDB does: 1146, never an empty set.
	if (/FROM `nosuch\w*`/.test(sql)) {
		throw Object.assign(new Error("Table 'nosuch' doesn't exist"), { errno: 1146 });
	}
	const inMatch = /FROM `big` WHERE `(\w+)` IN/.exec(sql);
	if (inMatch) {
		const column = inMatch[1] as keyof (typeof bigRows)[number];
		const wanted = new Set(params.map(String));
		return withLimit(
			sql,
			bigRows.filter((row) => wanted.has(String(row[column]))),
			params,
		) as DbRow[];
	}
	if (sql.includes('COUNT(*)')) return [{ total: srcRows.length }];
	if (sql.includes('FROM `src`')) return project(sql, withLimit(sql, srcRows, params)) as DbRow[];
	return [];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => {
	statements.length = 0;
	invalidateSchemaCache();
});

let ipSeq = 0;
function get(path: string): Promise<Response> {
	return handler(
		new Request(`http://localhost${path}`, {
			headers: { 'x-forwarded-for': `198.18.0.${++ipSeq}` },
		}),
	);
}

describe('the result budget (RCX-118): rows and bytes, charged where they are read', () => {
	test('rows past the limit stop the request as a 413', () => {
		withRequestBudget(
			() => {
				chargeResult(Array.from({ length: 10 }, () => ({})));
				expect(() => chargeResult([{}])).toThrow(ResponseTooLargeError);
			},
			500,
			{ rows: 10, bytes: Number.MAX_SAFE_INTEGER },
		);
	});

	test('bytes past the limit stop the request as a 413', () => {
		withRequestBudget(
			() => {
				expect(() => chargeResult([{ t: 'x'.repeat(200) }])).toThrow(ResponseTooLargeError);
			},
			500,
			{ rows: 1000, bytes: 100 },
		);
	});

	test('a re-entrant scope (the /batch shape) shares ONE result budget', () => {
		withRequestBudget(
			() => {
				chargeResult([{ t: 'x'.repeat(60) }]);
				withRequestBudget(() => {
					expect(() => chargeResult([{ t: 'x'.repeat(60) }])).toThrow(ResponseTooLargeError);
				});
			},
			500,
			{ rows: 1000, bytes: 100 },
		);
	});

	test('every result set is charged through dbExecute — the one chokepoint', async () => {
		await withRequestBudget(async () => {
			await dbExecute(DB, 'SELECT * FROM `src` LIMIT ? OFFSET ?', [3, 0], SRC_READ);
			expect(currentResultSpent()).toEqual({
				rows: 3,
				bytes: estimateResultBytes(srcRows.slice(0, 3)),
			});
		});
	});

	test('a spent result budget refuses the NEXT statement before it is sent', async () => {
		await withRequestBudget(
			async () => {
				expect(() => chargeResult(Array.from({ length: 11 }, () => ({})))).toThrow(
					ResponseTooLargeError,
				);
				statements.length = 0;
				await expect(
					dbExecute(DB, 'SELECT * FROM `src` LIMIT ? OFFSET ?', [3, 0], SRC_READ),
				).rejects.toThrow(ResponseTooLargeError);
				expect(statements).toEqual([]);
			},
			500,
			{ rows: 10, bytes: Number.MAX_SAFE_INTEGER },
		);
	});

	test('a 413 is a request stop: no best-effort catch may swallow it', () => {
		expect(isRequestStop(new ResponseTooLargeError('x'))).toBe(true);
	});

	test('the published bounds are what a served request gets', () => {
		expect(MAX_ROWS_PER_REQUEST).toBe(20_000);
		expect(MAX_RESULT_BYTES_PER_REQUEST).toBe(32 * 1024 * 1024);
	});
});

describe('an oversized page is refused through the real chain, not materialised (RCX-118)', () => {
	test('limit=1000 of 40 KB transcriptions (~40 MB) → 413 problem+json', async () => {
		const res = await get(`/${DB}/tables/src/records?limit=1000`);
		expect(res.status).toBe(413);
		expect(res.headers.get('content-type')).toContain('application/problem+json');
		const body = (await res.json()) as { type: string };
		expect(body.type).toEndWith('/response-too-large');
	});

	test('W7 #5: the oversized read is NEVER SENT — only its size probe reaches the database', async () => {
		// The seam answers probes itself here ({ probes: true }), measuring the statement inside
		// the probe the way MariaDB would, and records every statement that arrived.
		const sent: string[] = [];
		const probeOf = new RegExp(
			`^SELECT COUNT\\(\\*\\) AS probe_rows, .* FROM \\((.*)\\) AS ${PROBE_ALIAS}$`,
			's',
		);
		__setTestDbExecute(
			async (db, sql, params) => {
				sent.push(sql);
				const inner = probeOf.exec(sql)?.[1];
				if (inner === undefined) return seam(db, sql, params);
				const rows = await seam(db, inner, params);
				return [{ probe_rows: rows.length, probe_chars: estimateResultBytes(rows) }];
			},
			{ probes: true },
		);
		try {
			const res = await get(`/${DB}/tables/src/records?limit=1000`);
			expect(res.status).toBe(413);
			const probes = sent.filter((sql) => sql.includes(PROBE_ALIAS));
			const reads = sent.filter((sql) => /FROM `src`/.test(sql) && !sql.includes(PROBE_ALIAS));
			expect(probes).toHaveLength(1);
			expect(reads, 'the ~40 MB page was read before the 413').toEqual([]);

			// Control: the same page projected to small columns is probed, fits, and is read.
			sent.length = 0;
			const small = await get(`/${DB}/tables/src/records?limit=1000&fields=section_id,lang`);
			expect(small.status).toBe(200);
			expect(
				sent.filter((sql) => /FROM `src`/.test(sql) && !sql.includes(PROBE_ALIAS)),
			).toHaveLength(1);
		} finally {
			__setTestDbExecute(seam);
		}
	});

	test('the same page projected to small columns is served', async () => {
		const res = await get(`/${DB}/tables/src/records?limit=1000&fields=section_id,lang`);
		expect(res.status).toBe(200);
	});

	test('a /batch envelope shares one budget: halves that fit alone do not fit together', async () => {
		const half = { path: `/${DB}/tables/src/records`, params: { limit: 500 } };
		const res = await handler(
			new Request('http://localhost/batch', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.18.1.1' },
				body: JSON.stringify({
					queries: [
						{ id: 'a', ...half },
						{ id: 'b', ...half },
					],
				}),
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { results: Array<{ id: string; status: number }> };
		const statuses = body.results.map((result) => result.status).sort();
		expect(statuses).toContain(413);
	});

	test('timing no longer rewrites the body: the served JSON has no meta.response_time_ms', async () => {
		const res = await get(`/${DB}/tables/src/records?limit=1&fields=section_id`);
		expect(res.headers.get('x-response-time')).toMatch(/ms$/);
		const body = (await res.json()) as { meta?: Record<string, unknown> };
		expect(body.meta?.response_time_ms).toBeUndefined();
	});
});

describe('W7 review 2 #3/#4: a row read and its probe share ONE projection', () => {
	test('a declaration that repeats a column is refused before anything is sent', async () => {
		statements.length = 0;
		await expect(
			dbExecute(DB, 'SELECT `section_id`, `section_id` FROM `src`', [], {
				columns: ['section_id', 'section_id'],
			}),
		).rejects.toThrow('declared the column "section_id" twice');
		expect(statements).toEqual([]);
	});

	test('a read returning other columns than its probe measured fails closed', async () => {
		const answer = (extra: boolean) => async (_db: string, sql: string) =>
			sql.includes(PROBE_ALIAS)
				? [{ probe_rows: 1, probe_chars: 20 }]
				: [extra ? { section_id: 1, lang: 'lg-eng' } : { section_id: 1 }];
		try {
			__setTestDbExecute(answer(true), { probes: true });
			await expect(
				dbExecute(DB, 'SELECT `section_id` FROM `src`', [], { columns: ['section_id'] }),
			).rejects.toThrow('other columns than its probe measured');
			// Control: the rows the probe measured pass.
			__setTestDbExecute(answer(false), { probes: true });
			expect(
				await dbExecute(DB, 'SELECT `section_id` FROM `src`', [], { columns: ['section_id'] }),
			).toEqual([{ section_id: 1 }]);
		} finally {
			__setTestDbExecute(seam);
		}
	});

	test('?fields naming a column twice is ONE projected column, served (was 500: errno 1060)', async () => {
		statements.length = 0;
		const res = await get(`/${DB}/tables/src/records?limit=1&fields=section_id,lang,section_id`);
		expect(res.status).toBe(200);
		const read = statements.find(
			(sql) => /FROM `src`/.test(sql) && !sql.includes(PROBE_ALIAS) && !sql.includes('COUNT('),
		);
		expect(read).toStartWith('SELECT `section_id`, `lang` FROM `src`');
	});

	test('the whole-table read projects the columns EXPLICITLY, never `*`', async () => {
		statements.length = 0;
		const res = await get(`/${DB}/tables/src/records?limit=1`);
		expect(res.status).toBe(200);
		const read = statements.find(
			(sql) => /FROM `src`/.test(sql) && !sql.includes(PROBE_ALIAS) && !sql.includes('COUNT('),
		);
		expect(read).toStartWith(
			`SELECT ${(COLUMNS_OF.src as string[]).map((c) => `\`${c}\``).join(', ')} FROM`,
		);
	});
});

describe('a resolve target must be a record key, and its statement is bounded (RCX-115)', () => {
	const page = [{ section_id: 1, rel: JSON.stringify([0, 1]) }];

	test('a non-key target column (a published boolean) is a 400 through the REST door', async () => {
		const map = encodeURIComponent(JSON.stringify({ rel: 'big.flag' }));
		const res = await get(
			`/${DB}/tables/src/records?limit=1&fields=section_id,rel&resolve_relations=${map}`,
		);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { detail: string }).detail).toContain('not a unique key');
		// Refused before any statement against `big` was built.
		expect(statements.some((sql) => sql.includes('FROM `big`'))).toBe(false);
	});

	test('a nested (dotted key) target is checked too', async () => {
		const map = JSON.stringify({ rel: 'big', 'rel.title': 'big.flag' });
		await expect(resolveRelations(DB, structuredClone(page), map)).rejects.toThrow(
			'not a unique key',
		);
	});

	test('a target table that does not exist is skipped, never cached, never a 400', async () => {
		const rows = [{ section_id: 1, rel: JSON.stringify([1, 2]) }];
		for (let i = 0; i < 3; i++) {
			const [row] = await resolveRelations(
				DB,
				structuredClone(rows),
				JSON.stringify({ rel: `nosuch${i}.term_key` }),
			);
			// Resolution is decoration: the cell comes back as it was.
			expect(row.rel).toBe(rows[0].rel);
		}
		// No key lookup was ever made for a table that does not exist, so a caller naming
		// random tables cannot grow the key cache.
		expect(statements.some((sql) => sql.includes('INFORMATION_SCHEMA.STATISTICS'))).toBe(false);
	});

	test('the key lookup itself refuses a table that does not exist (its cache holds real tables only)', async () => {
		await expect(columnIsRecordKey(DB, 'nosuch_direct', 'term_key')).rejects.toThrow(NotFoundError);
		expect(statements.some((sql) => sql.includes('INFORMATION_SCHEMA.STATISTICS'))).toBe(false);
	});

	test('a column with a UNIQUE index is accepted and resolves one row per id', async () => {
		const rows = [{ section_id: 1, rel: JSON.stringify([100_003, 100_004]) }];
		const [row] = await resolveRelations(DB, rows, JSON.stringify({ rel: 'big.term_key' }));
		expect((row.rel as unknown[]).length).toBe(2);
	});

	test('every resolve statement carries a row LIMIT of ids × MAX_RESOLVE_ROWS_PER_ID', async () => {
		// A broken publication where section_id is NOT unique: every row answers id 1.
		const ids = Array.from({ length: MAX_RESOLVE_ROWS }, () => 1);
		const original = bigRows.map((row) => row.section_id);
		for (const row of bigRows) row.section_id = 1;
		try {
			const [row] = await resolveRelations(
				DB,
				[{ section_id: 9, rel: JSON.stringify(ids) }],
				JSON.stringify({ rel: 'big' }),
			);
			// Duplicate ids are sent once, so the bound is 1 × MAX_RESOLVE_ROWS_PER_ID — not the table.
			expect((row.rel as unknown[]).length).toBeLessThanOrEqual(MAX_RESOLVE_ROWS_PER_ID);
			expect(statements.find((sql) => sql.includes('FROM `big`'))).toMatch(/LIMIT \d+$/);
		} finally {
			for (const [i, row] of bigRows.entries()) row.section_id = original[i];
		}
	});

	// TODO-107: a column is read ONCE across the page, so a row many cells name is fetched once
	// but serialised once per cell. The copies are charged too (resolve.service placeRows).
	const repeated = (n: number) =>
		Array.from({ length: n }, (_, i) => ({ section_id: i, rel: JSON.stringify([1, 2, 3, 4, 5]) }));
	const resolveUnder = (rows: Record<string, unknown>[], map: Record<string, string>) =>
		withRequestBudget(
			async () =>
				resolveRelations(DB, rows, JSON.stringify(map)).then(
					() => null,
					(error) => error,
				),
			500,
			{ rows: 50, bytes: Number.MAX_SAFE_INTEGER },
		);

	test('rows shared by many cells are charged per copy: 20 cells x the same 5 ids is a 413', async () => {
		expect(await resolveUnder(repeated(20), { rel: 'big' })).toBeInstanceOf(ResponseTooLargeError);
	});

	test('copies are charged exactly, never over: 9 cells x the same 5 ids (45 rows) still answers', async () => {
		expect(await resolveUnder(repeated(9), { rel: 'big' })).toBeNull();
	});

	test('the rows a resolution returns are charged: a fan-out past the row budget is a 413', async () => {
		const rows = Array.from({ length: 20 }, (_, i) => ({
			section_id: i,
			// Distinct ids per row: a column is read once across the page (TODO-107), so repeated
			// ids would be one 5-row read, not a fan-out.
			rel: JSON.stringify([1, 2, 3, 4, 5].map((n) => i * 5 + n)),
		}));
		const thrown = await withRequestBudget(
			async () =>
				resolveRelations(DB, rows, JSON.stringify({ rel: 'big' })).then(
					() => null,
					(error) => error,
				),
			500,
			{ rows: 50, bytes: Number.MAX_SAFE_INTEGER },
		);
		expect(thrown).toBeInstanceOf(ResponseTooLargeError);
	});
});

// Keep config referenced so the import is not elided: the chain reads it at request time.
void config;
