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
	MAX_NOTICE_VALUE_CHARS,
	MAX_RESOLVE_NOTICES,
	MAX_RESOLVE_ROWS,
	MAX_RESOLVE_ROWS_PER_ID,
	MAX_RESULT_BYTES_PER_REQUEST,
	MAX_ROWS_PER_REQUEST,
} from '../src/constants';
import { __setTestDbExecute, dbExecute } from '../src/db/pool';
import { PROBE_ALIAS } from '../src/db/result-probe';
import type { DbRow } from '../src/db/types';
import { isRequestStop, NotFoundError, ResponseTooLargeError } from '../src/errors';
import { handleToolCall } from '../src/mcp/tools';
import {
	chargeResult,
	currentResultSpent,
	estimateResultBytes,
	withRequestBudget,
} from '../src/security/request-budget';
import { raiseNonUniqueMatch, resolveRelations } from '../src/services/resolve.service';
import {
	columnIsRecordKey,
	invalidateSchemaCache,
	tableExists,
} from '../src/services/schema.service';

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
	bucket: i % 60, // non-unique, 60 distinct values: past the alert cap
	label: i < 2 ? 'L'.repeat(300) : `label ${i + 1}`, // one long ambiguous value
	peers: JSON.stringify([0, 1]), // a nested relation onto `flag`
}));

const srcRows = Array.from({ length: 1000 }, (_, i) => ({
	section_id: i + 1,
	lang: 'lg-eng',
	rel: JSON.stringify([0, 1]),
	transcription: TRANSCRIPTION,
}));

const COLUMNS_OF: Record<string, string[]> = {
	big: ['section_id', 'lang', 'flag', 'term_key', 'title', 'bucket', 'label', 'peers'],
	src: ['section_id', 'lang', 'rel', 'transcription'],
};

/** The read of `src` rows the chokepoint tests send (its projection: every column). */
const SRC_READ = { columns: COLUMNS_OF.src as string[], table: 'src' };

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
			// (label, lang): one value per LANGUAGE row, so several records — never a key (#3).
			{ INDEX_NAME: 'uq_label_lang', COLUMN_NAME: 'label' },
			{ INDEX_NAME: 'uq_label_lang', COLUMN_NAME: 'lang' },
		];
	}
	// A table the seam does not hold answers as MariaDB does: 1146, never an empty set.
	if (/FROM `nosuch\w*`/.test(sql)) {
		throw Object.assign(new Error("Table 'nosuch' doesn't exist"), { errno: 1146 });
	}
	// A non-unique resolve target (owner ruling 2026-12-06): the per-id tally, then the
	// winners' rows — answered from bigRows the way MariaDB would.
	const tally = /^SELECT `(\w+)` AS match_value.* FROM `big` WHERE/.exec(sql);
	if (tally) {
		const column = tally[1] as keyof (typeof bigRows)[number];
		const groups = new Map<string, number[]>();
		for (const row of bigRows) {
			if (!params.map(String).includes(String(row[column]))) continue;
			const ids = groups.get(String(row[column])) ?? [];
			ids.push(row.section_id);
			groups.set(String(row[column]), ids);
		}
		return [...groups].map(([value, ids]) => ({
			match_value: value,
			matches: new Set(ids).size,
			kept_section_id: Math.max(...ids),
		})) as DbRow[];
	}
	const winners = /FROM `big` t JOIN \(SELECT `(\w+)` AS match_value/.exec(sql);
	if (winners) {
		const column = winners[1] as keyof (typeof bigRows)[number];
		// The kept record per value, by the aggregate the statement names (MAX = the last).
		const pick =
			/\) w ON/.test(sql) && /MIN\(`section_id`\) AS kept_section_id/.test(sql)
				? Math.min
				: Math.max;
		const last = new Map<string, number>();
		for (const row of bigRows)
			if (params.map(String).includes(String(row[column])))
				last.set(
					String(row[column]),
					pick(last.get(String(row[column])) ?? row.section_id, row.section_id),
				);
		return project(
			sql,
			withLimit(
				sql,
				bigRows.filter((row) => last.get(String(row[column])) === row.section_id),
				params,
			),
		) as DbRow[];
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
	if (sql.includes('FROM `src`')) {
		// The record door's WHERE `section_id` = ? (the only equality the doors send here).
		const rows = /`section_id` = \?/.test(sql)
			? srcRows.filter((row) => row.section_id === Number(params[0]))
			: srcRows;
		return project(sql, withLimit(sql, rows, params)) as DbRow[];
	}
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
				table: 'src',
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
				dbExecute(DB, 'SELECT `section_id` FROM `src`', [], {
					columns: ['section_id'],
					table: 'src',
				}),
			).rejects.toThrow('other columns than its probe measured');
			// Control: the rows the probe measured pass.
			__setTestDbExecute(answer(false), { probes: true });
			expect(
				await dbExecute(DB, 'SELECT `section_id` FROM `src`', [], {
					columns: ['section_id'],
					table: 'src',
				}),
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

describe('a non-unique resolve target: the LAST match wins, with an alert; every statement bounded (RCX-115, owner ruling 2026-12-06)', () => {
	type Notice = {
		code: string;
		table: string;
		column: string;
		value: unknown;
		matches: number;
		kept_section_id: number;
		suppressed?: number;
	};

	test('a non-key target column (a published boolean) is ANSWERED through the REST door — one record per id, a notice per ambiguous id', async () => {
		const map = encodeURIComponent(JSON.stringify({ rel: 'big.flag' }));
		const res = await get(
			`/${DB}/tables/src/records?limit=1&fields=section_id,rel&resolve_relations=${map}`,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			data: { rel: { section_id: number; flag: number }[] }[];
			notices: Notice[];
		};
		// flag 0 is every odd section_id, flag 1 every even one: the last of each wins.
		expect(body.data[0]?.rel.map((row) => [row.flag, row.section_id])).toEqual([
			[0, BIG_ROWS - 1],
			[1, BIG_ROWS],
		]);
		expect(
			body.notices.map((n) => [
				n.code,
				n.table,
				n.column,
				String(n.value),
				n.matches,
				n.kept_section_id,
			]),
		).toEqual([
			['resolve.non_unique_match', 'big', 'flag', '0', BIG_ROWS / 2, BIG_ROWS - 1],
			['resolve.non_unique_match', 'big', 'flag', '1', BIG_ROWS / 2, BIG_ROWS],
		]);
		// Never the matching half of the table: the rows read are the winners', under the row LIMIT.
		const read = statements.find((sql) => sql.includes(' t JOIN (SELECT'));
		expect(read).toMatch(/LIMIT \d+$/);
	});

	test('ONE notice and ONE warning per (table, column, value), however many rows meet it (review #4/#10)', async () => {
		const warned: string[] = [];
		const warn = console.warn;
		console.warn = (...args: unknown[]) => void warned.push(args.join(' '));
		try {
			const notices: Notice[] = [];
			const rows = Array.from({ length: 5 }, (_, i) => ({
				section_id: i + 1,
				rel: JSON.stringify([0, 1]),
			}));
			await resolveRelations(DB, rows, JSON.stringify({ rel: 'big.flag' }), notices as never);
			expect(notices.map((n) => String(n.value))).toEqual(['0', '1']);
			expect(warned).toHaveLength(2);
		} finally {
			console.warn = warn;
		}
	});

	test('past MAX_RESOLVE_NOTICES distinct alerts: exactly cap + 1 entries and cap + 1 log lines (review S2-1)', async () => {
		const warned: string[] = [];
		const warn = console.warn;
		console.warn = (...args: unknown[]) => void warned.push(args.join(' '));
		try {
			const notices: Notice[] = [];
			// 60 distinct ambiguous buckets, 30 ids per cell (MAX_RESOLVE_ROWS is 50), each met twice.
			const cell = (from: number) => JSON.stringify(Array.from({ length: 30 }, (_, i) => from + i));
			const rows = [cell(0), cell(30), cell(0), cell(30)].map((rel, i) => ({
				section_id: i + 1,
				rel,
			}));
			await resolveRelations(DB, rows, JSON.stringify({ rel: 'big.bucket' }), notices as never);
			expect(notices).toHaveLength(MAX_RESOLVE_NOTICES + 1);
			expect(notices.filter((n) => n.code === 'resolve.non_unique_match')).toHaveLength(
				MAX_RESOLVE_NOTICES,
			);
			const summary = notices.at(-1);
			expect(summary?.code).toBe('resolve.notices_suppressed');
			expect(summary?.suppressed).toBe(60 - MAX_RESOLVE_NOTICES);
			expect(warned).toHaveLength(MAX_RESOLVE_NOTICES + 1);
		} finally {
			console.warn = warn;
		}
	});

	test('an alert repeats a long value CUT, in the notice and the log (review S2-1)', async () => {
		const warned: string[] = [];
		const warn = console.warn;
		console.warn = (...args: unknown[]) => void warned.push(args.join(' '));
		try {
			const notices: Notice[] = [];
			const rows = [{ section_id: 1, rel: JSON.stringify(['L'.repeat(300)]) }];
			await resolveRelations(DB, rows, JSON.stringify({ rel: 'big.label' }), notices as never);
			expect([...String(notices[0]?.value)]).toHaveLength(MAX_NOTICE_VALUE_CHARS + 1);
			expect(String(notices[0]?.value)).toEndWith('…');
			expect(warned).toHaveLength(1);
			expect(warned[0]).not.toContain('L'.repeat(MAX_NOTICE_VALUE_CHARS + 1));
		} finally {
			console.warn = warn;
		}
	});

	test('each NEW alert is charged to the result budget like a row; a repeat is not (review S2-1)', () => {
		withRequestBudget(() => {
			const notices: Notice[] = [];
			raiseNonUniqueMatch(notices as never, 'big', 'flag', { value: 0, matches: 2, kept: 9 });
			const once = currentResultSpent();
			expect(once?.rows).toBe(1);
			expect(once?.bytes).toBeGreaterThan(0);
			raiseNonUniqueMatch(notices as never, 'big', 'flag', { value: 0, matches: 3, kept: 9 });
			expect(currentResultSpent()).toEqual(once);
			// The merged count is the larger one.
			expect(notices.map((n) => n.matches)).toEqual([3]);
		});
	});

	test('the suppressed entry is charged once, like the alerts before it (review 2 #2)', () => {
		withRequestBudget(() => {
			const notices: Notice[] = [];
			const raise = (i: number) =>
				raiseNonUniqueMatch(notices as never, 'big', 'bucket', { value: i, matches: 2, kept: i });
			for (let i = 0; i < MAX_RESOLVE_NOTICES; i++) raise(i);
			expect(currentResultSpent()?.rows).toBe(MAX_RESOLVE_NOTICES);
			raise(MAX_RESOLVE_NOTICES);
			expect(currentResultSpent()?.rows).toBe(MAX_RESOLVE_NOTICES + 1);
			raise(MAX_RESOLVE_NOTICES + 1);
			expect(currentResultSpent()?.rows).toBe(MAX_RESOLVE_NOTICES + 1);
			expect(notices.at(-1)?.suppressed).toBe(2);
		});
	});

	test('the alert identity is the FULL value, never the cut one (review 2 #3)', () => {
		const notices: Notice[] = [];
		const prefix = 'P'.repeat(MAX_NOTICE_VALUE_CHARS);
		raiseNonUniqueMatch(notices as never, 'big', 'label', {
			value: `${prefix}a`,
			matches: 2,
			kept: 1,
		});
		raiseNonUniqueMatch(notices as never, 'big', 'label', {
			value: `${prefix}b`,
			matches: 2,
			kept: 2,
		});
		// Both are shown cut to the same text, and both are reported.
		expect(notices.map((n) => n.kept_section_id)).toEqual([1, 2]);
		expect(new Set(notices.map((n) => n.value)).size).toBe(1);
	});

	test("with the database's equality key, spellings of ONE group are one alert; another key is another (review 2 #4)", () => {
		const notices: Notice[] = [];
		raiseNonUniqueMatch(
			notices as never,
			'big',
			'label',
			{ value: 'abc', matches: 3, kept: 7 },
			'k1',
		);
		raiseNonUniqueMatch(
			notices as never,
			'big',
			'label',
			{ value: 'ÁBC', matches: 4, kept: 7 },
			'k1',
		);
		raiseNonUniqueMatch(
			notices as never,
			'big',
			'label',
			{ value: 'abc', matches: 2, kept: 9 },
			'k2',
		);
		expect(notices.map((n) => [n.value, n.matches, n.kept_section_id])).toEqual([
			['abc', 4, 7],
			['abc', 2, 9],
		]);
	});

	test('a UNIQUE (single-column) target resolves existing ids with NO tally and NO notice (review #7)', async () => {
		const notices: Notice[] = [];
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 1, rel: JSON.stringify([100_003, 100_004]) }],
			JSON.stringify({ rel: 'big.term_key' }),
			notices as never,
		);
		expect(((row?.rel ?? []) as { section_id: number }[]).map((r) => r.section_id)).toEqual([3, 4]);
		expect(notices).toEqual([]);
		expect(statements.some((sql) => sql.includes('AS match_value'))).toBe(false);
	});

	test('a NESTED (dotted key) non-unique target alerts into the same sink (review #8/#11)', async () => {
		const notices: Notice[] = [];
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 1, rel: JSON.stringify([3]) }],
			JSON.stringify({ rel: 'big', 'rel.peers': 'big.flag' }),
			notices as never,
		);
		const nested = ((row?.rel ?? []) as { peers: { section_id: number }[] }[])[0]?.peers;
		// Only the winners: the last flag-0 and the last flag-1 record.
		expect(nested?.map((r) => r.section_id)).toEqual([BIG_ROWS - 1, BIG_ROWS]);
		expect(notices.map((n) => [n.code, n.table, n.column, String(n.value)])).toEqual([
			['resolve.non_unique_match', 'big', 'flag', '0'],
			['resolve.non_unique_match', 'big', 'flag', '1'],
		]);
	});

	test('EVERY door that resolves serves the notices: REST list / record / search, MCP list_records / get_record / fulltext_search', async () => {
		const map = JSON.stringify({ rel: 'big.flag' });
		const query = `fields=section_id,rel&resolve_relations=${encodeURIComponent(map)}`;
		const rest = async (path: string) =>
			((await (await get(path)).json()) as { notices?: Notice[] }).notices;
		const mcp = async (name: string, args: Record<string, unknown>) => {
			const text =
				(await handleToolCall(name, { db: DB, resolve_relations: map, ...args })).content[0]
					?.text ?? '';
			if (!text.startsWith('{')) throw new Error(`${name}: ${text}`);
			return (JSON.parse(text) as { notices?: Notice[] }).notices;
		};
		const served = {
			'REST list': await rest(`/${DB}/tables/src/records?limit=1&${query}`),
			'REST record': await rest(`/${DB}/tables/src/records/1?${query}`),
			'REST search': await rest(
				`/${DB}/tables/src/search?q=x&column=transcription&limit=1&resolve_relations=${encodeURIComponent(map)}`,
			),
			'MCP search_records': await mcp('search_records', {
				table: 'src',
				limit: 1,
				fields: 'section_id,rel',
			}),
			'MCP get_record': await mcp('get_record', {
				table: 'src',
				section_id: 1,
				fields: 'section_id,rel',
			}),
			'MCP fulltext_search': await mcp('fulltext_search', {
				table: 'src',
				q: 'x',
				column: 'transcription',
				limit: 1,
			}),
		};
		for (const [door, notices] of Object.entries(served))
			expect(
				notices?.map((n) => [n.code, String(n.value)]),
				door,
			).toEqual([
				['resolve.non_unique_match', '0'],
				['resolve.non_unique_match', '1'],
			]);
	});

	test('a unique target raises no notice: the key is absent from the body', async () => {
		const map = encodeURIComponent(JSON.stringify({ rel: 'big.term_key' }));
		const res = await get(
			`/${DB}/tables/src/records?limit=1&fields=section_id,rel&resolve_relations=${map}`,
		);
		expect(res.status).toBe(200);
		expect(Object.hasOwn((await res.json()) as object, 'notices')).toBe(false);
	});

	test("a target table that does not exist is the caller's 400 (TODO-109), never a key lookup", async () => {
		const rows = [{ section_id: 1, rel: JSON.stringify([1, 2]) }];
		for (let i = 0; i < 3; i++) {
			await expect(
				resolveRelations(
					DB,
					structuredClone(rows),
					JSON.stringify({ rel: `nosuch${i}.term_key` }),
					[],
				),
			).rejects.toThrow(`resolve_relations target table "nosuch${i}" does not exist`);
		}
		// No key lookup was ever made for a table that does not exist, so a caller naming
		// random tables cannot grow the key cache.
		expect(statements.some((sql) => sql.includes('INFORMATION_SCHEMA.STATISTICS'))).toBe(false);
	});

	test('the key lookup itself refuses a table that does not exist (its cache holds real tables only)', async () => {
		await expect(columnIsRecordKey(DB, 'nosuch_direct', 'term_key')).rejects.toThrow(NotFoundError);
		expect(statements.some((sql) => sql.includes('INFORMATION_SCHEMA.STATISTICS'))).toBe(false);
	});

	test('a UNIQUE (column, lang) index is NOT a record key; only a single-column UNIQUE is (review #3)', async () => {
		expect(await columnIsRecordKey(DB, 'big', 'term_key')).toBe(true);
		expect(await columnIsRecordKey(DB, 'big', 'label')).toBe(false);
	});

	test('a column with a UNIQUE index is accepted and resolves one row per id', async () => {
		const rows = [{ section_id: 1, rel: JSON.stringify([100_003, 100_004]) }];
		const [row] = await resolveRelations(DB, rows, JSON.stringify({ rel: 'big.term_key' }), []);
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
				[],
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
				resolveRelations(DB, rows, JSON.stringify(map), []).then(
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
		// The schema lookup of `big` is a charged read of one row per column: warmed outside the
		// budget, so the bound measures the resolved rows only, whatever the fixture's width.
		await tableExists(DB, 'big');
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
				resolveRelations(DB, rows, JSON.stringify({ rel: 'big' }), []).then(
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
