/**
 * What a search ADDS to the rows it read, after the read:
 *
 *   RCY-274 — fulltext result previews (`fragments`) were built after the result budget and
 *             never charged: single letters MATCH ignores still each added 3 highlighted
 *             excerpts per row, so a page answered well past the 20k-row / ~32 MB bound. The
 *             decoration is now charged, row by row, as it is built (same rule as a read).
 *   RCY-280 — the preview ran on the JSON-DECODED cell: a hit in a FULLTEXT column holding a
 *             JSON array threw TypeError (a logged 500 any caller could mint). It now runs on
 *             the RAW stored text.
 *   RCY-281 — the text-fragment page lookup scanned the WHOLE uncapped text once per fragment
 *             (up to 100 per request), defeating the 1 MB MAX_SCAN_LENGTH bound. One pass now,
 *             over the scanned prefix only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { avSchema, dbNames } from '../src/config';
import { MAX_SCAN_LENGTH } from '../src/constants';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { ResponseTooLargeError } from '../src/errors';
import { handleToolCall } from '../src/mcp/tools';
import {
	currentResultSpent,
	estimateResultBytes,
	withRequestBudget,
} from '../src/security/request-budget';
import { invalidateSchemaCache } from '../src/services/schema.service';
import { fulltextSearch, textFragments } from '../src/services/search.service';
import { __observePageScan, pageAtPosition, pagesAtPositions } from '../src/utils/fragments';

const DB = dbNames[0] as string;

/** Spanish-like prose, dense in single letters. */
const PROSE =
	'la guerra de los años en la sierra fue larga y dura para todos los vecinos del valle '.repeat(
		40,
	);

const TABLES: Record<
	string,
	{ columns: string[]; rows: () => Record<string, unknown>[]; fulltext: string[] }
> = {
	ft_prose: {
		columns: ['section_id', 'transcription'],
		rows: () => Array.from({ length: 50 }, (_, i) => ({ section_id: i + 1, transcription: PROSE })),
		fulltext: ['transcription'],
	},
	ft_json: {
		columns: ['section_id', 'places'],
		rows: () => [{ section_id: 1, places: '["Madrid","España"]' }],
		fulltext: ['places'],
	},
	long_texts: {
		columns: ['section_id', 'transcription'],
		rows: () => LONG_ROWS.map((transcription, i) => ({ section_id: i + 1, transcription })),
		fulltext: ['transcription'],
	},
	[avSchema.table]: {
		columns: ['section_id', avSchema.interviewMediaColumn],
		rows: () => [{ section_id: 1, [avSchema.interviewMediaColumn]: JSON.stringify(tapes) }],
		fulltext: [],
	},
	[avSchema.mediaTable]: {
		columns: ['section_id', avSchema.transcriptionColumn],
		rows: () => [],
		fulltext: [],
	},
	book: {
		columns: ['section_id', 'text'],
		rows: () => [{ section_id: 1, text: bookText }],
		fulltext: [],
	},
};

let bookText = '';
const FOUR_TAPES = ['1', '2', '3', '4'];
/** The interview's tapes; one past the fourth has an empty transcription. */
let tapes = FOUR_TAPES;
/** RDA-420/459: texts of 900,000 characters; the word sits at the end of the last one. */
const LONG = 'palabra corta '.repeat(65_000).slice(0, 900_000);
const LONG_ROWS = [LONG, LONG, LONG, `${LONG.slice(0, 1000)} exilio`];
const tapeOf = (params: unknown[]) => LONG_ROWS[Number(params[0]) - 1] ?? '';

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	const table = TABLES[String(params[0])];
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return (table?.columns ?? []).map((name) => ({ COLUMN_NAME: name, DATA_TYPE: 'text' }));
	}
	if (sql.includes('INDEX_TYPE'))
		return (table?.fulltext ?? []).map((name) => ({ INDEX_NAME: name, COLUMN_NAME: name }));
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	const from = /FROM `(\w+)`/.exec(sql)?.[1] as string;
	const rows = TABLES[from]?.rows() ?? [];
	if (sql.includes('COUNT(*)')) return [{ total: rows.length }];
	if (sql.includes('MATCH(')) return rows.map((row) => ({ ...row, relevance: 1 }));
	if (from === 'long_texts') return [{ transcription: tapeOf(params) }];
	if (from === avSchema.mediaTable) return [{ [avSchema.transcriptionColumn]: tapeOf(params) }];
	return rows.slice(0, 1);
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => invalidateSchemaCache());

const search = (table: string, q: string) =>
	fulltextSearch(DB, table, { q, limit: 100, offset: 0 });

describe('RCY-280: a preview over a JSON-valued FULLTEXT cell', () => {
	test('REST: a hit in a JSON-array column answers 200 with a preview of the stored text', async () => {
		const res = await handler(
			new Request(`http://localhost/${DB}/tables/ft_json/search?q=Madrid&column=places`, {
				headers: { 'x-forwarded-for': '198.18.80.1' },
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			data: Array<{ places: unknown; fragments: Array<{ text: string }> }>;
		};
		expect(body.data[0]?.places).toEqual(['Madrid', 'España']);
		expect(body.data[0]?.fragments[0]?.text).toContain('<mark>Madrid</mark>');
	});

	test('MCP fulltext_search: the same hit is a result, not an error', async () => {
		const result = await handleToolCall('fulltext_search', {
			table: 'ft_json',
			q: 'Madrid',
			column: 'places',
		});
		expect(result.content[0]?.text).not.toStartWith('Error');
	});
});

describe('RCY-274: the previews a search adds are charged to the result budget', () => {
	const q = 'guerra los la años sierra fue larga dura todos vecinos';

	test('a page whose rows fit but whose previews do not is a 413', async () => {
		// The 50 rows read weigh ~170 KB; their previews (10 words x 3 excerpts each) weigh more.
		const rowsAlone = estimateResultBytes(TABLES.ft_prose.rows());
		const thrown = await withRequestBudget(
			() =>
				search('ft_prose', q).then(
					() => null,
					(error: unknown) => error,
				),
			500,
			{ rows: 20_000, bytes: rowsAlone * 2 },
		);
		expect(thrown).toBeInstanceOf(ResponseTooLargeError);
	});

	test('what a served search charged covers the rows AND the previews it returns', async () => {
		const { charged, served } = await withRequestBudget(async () => {
			const { rows } = await search('ft_prose', q);
			return { charged: currentResultSpent()?.bytes ?? 0, served: estimateResultBytes(rows) };
		});
		expect(charged).toBeGreaterThanOrEqual(served);
	});
});

describe('RCY-281: text-fragment pages are found in ONE pass over the scanned prefix', () => {
	test('pagesAtPositions answers what pageAtPosition answers, position by position', () => {
		const text = `intro [page-n-1] aaa [page-n-2] bbb [page-n-7] ccc`;
		const positions = [
			0,
			text.indexOf('aaa'),
			text.indexOf('bbb'),
			text.indexOf('ccc'),
			text.indexOf('[page-n-2]'),
		];
		expect(pagesAtPositions(text, positions)).toEqual(
			positions.map((position) => pageAtPosition(text, position)),
		);
		expect(pagesAtPositions('no tags here', [3])).toEqual([undefined]);
	});

	test('the lookup cost is the scanned prefix, not the whole text: ONE scan, bounded by the 1 MB prefix at 30 MB', async () => {
		// WORK, not wall-clock (review 2026-12-11): the page-marker scans and the characters they
		// read are counted through the seam — a loaded host cannot flake a count.
		const scans: number[] = [];
		__observePageScan((chars) => scans.push(chars));
		try {
			// Hits only in the first megabyte; no page marker anywhere after them.
			bookText = `${'abcdefghij '.repeat(1000)}${'z'.repeat(30 * MAX_SCAN_LENGTH)}`;
			const fragments = await textFragments(DB, 'book', 1, {
				terms: 'a b c d e f g h i j',
				column: 'text',
				max_characters: 320,
				max_occurrences: 10,
			});
			expect(fragments).toHaveLength(100);
		} finally {
			__observePageScan(null);
		}
		// Old: one whole-text walk per fragment — 100 scans of 30 MB.
		expect(scans).toHaveLength(1);
		expect(scans[0] as number).toBeLessThanOrEqual(MAX_SCAN_LENGTH + 32);
	});
});

// RDA-420/459: one scan budget per HTTP request, at every door, and a cut that is SAID.
describe('fragments: text nobody searched is reported, never an empty answer alone', () => {
	type Notice = { code: string; section_ids: number[]; message: string };
	type Answer = { data: Array<{ fragments?: unknown[] }>; notices?: Notice[] };
	let ip = 0;
	const send = (path: string, init: RequestInit = {}) =>
		handler(
			new Request(`http://localhost${path}`, {
				...init,
				headers: { ...init.headers, 'x-forwarded-for': `198.18.58.${++ip}` },
			}),
		);
	const answer = async (path: string) => (await (await send(path)).json()) as Answer;

	test('/search: the hit past the budget has no fragments, and the notice names it', async () => {
		const { data, notices } = await answer(
			`/${DB}/tables/long_texts/search?q=exilio&fields=section_id`,
		);
		expect(data).toHaveLength(4);
		expect(notices?.map(({ code, section_ids }) => ({ code, section_ids }))).toEqual([
			{ code: 'fragments.scan_truncated', section_ids: [3, 4] },
		]);
	});

	test('/av-fragments: the tapes the budget did not reach are named (REST and MCP)', async () => {
		const rest = await answer(
			`/${DB}/tables/${avSchema.table}/records/1/av-fragments?terms=exilio`,
		);
		expect(rest.data).toEqual([]);
		expect(rest.notices?.[0]?.section_ids).toEqual([3, 4]);
		const tool = await withRequestBudget(() =>
			handleToolCall('get_av_fragment', { db: DB, section_id: 1, terms: 'exilio' }),
		);
		expect((JSON.parse(tool.content[0]?.text as string) as Answer).notices).toEqual(
			rest.notices as Notice[],
		);
	});

	test('/av-fragments: the tapes past the 50th are named, unless the answer was already full (REST and MCP, RDA-803)', async () => {
		const many = Array.from({ length: 60 }, (_, i) => String(101 + i));
		const path = `/${DB}/tables/${avSchema.table}/records/1/av-fragments?terms=exilio`;
		try {
			tapes = many;
			const rest = await answer(path);
			expect(rest.data).toEqual([]);
			expect(rest.notices?.map(({ code, section_ids }) => ({ code, section_ids }))).toEqual([
				{ code: 'fragments.scan_truncated', section_ids: many.slice(50).map(Number) },
			]);
			const tool = await withRequestBudget(() =>
				handleToolCall('get_av_fragment', { db: DB, section_id: 1, terms: 'exilio' }),
			);
			expect((JSON.parse(tool.content[0]?.text as string) as Answer).notices).toEqual(
				rest.notices as Notice[],
			);
			tapes = ['4', ...many]; // the one passage asked for is on the first tape
			const full = await answer(path);
			expect([full.data.length, full.notices]).toEqual([1, undefined]);
		} finally {
			tapes = FOUR_TAPES;
		}
	});

	test('/fragments: a request fits ten terms over one text; no notice when every text was read', async () => {
		const { notices } = await answer(
			`/${DB}/tables/long_texts/records/1/fragments?terms=a1+b1+c1+d1+e1+f1+g1+h1+i1+j1`,
		);
		expect(notices).toBeUndefined();
		const filled = await answer(`/${DB}/tables/long_texts/search?q=palabra&limit=1`);
		// Every text had its three hits before the budget mattered to it, bar the one never read.
		expect(filled.notices?.[0]?.section_ids).toEqual([4]);
	});

	test('/batch: its sub-queries share the budget of the one request', async () => {
		const queries = [1, 2, 3, 4].map((id) => ({
			id: String(id),
			path: `/${DB}/tables/long_texts/records/${id}/fragments`,
			params: { terms: 'exilio' },
		}));
		const res = await send('/batch', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ queries }),
		});
		const { results } = (await res.json()) as { results: Array<{ status: number; data: Answer }> };
		expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200]);
		expect(results.filter((result) => result.data.notices !== undefined)).toHaveLength(2);
	});
});
