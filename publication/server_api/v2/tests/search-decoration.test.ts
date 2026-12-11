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
import { dbNames } from '../src/config';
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
import { pageAtPosition, pagesAtPositions } from '../src/utils/fragments';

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
	book: {
		columns: ['section_id', 'text'],
		rows: () => [{ section_id: 1, text: bookText }],
		fulltext: [],
	},
};

let bookText = '';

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
	const q = 'guerra e a o s n r i l d';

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

	test('the lookup cost is the scanned prefix, not the whole text: 30 MB costs what 1 MB costs', async () => {
		const timedFragments = async (chars: number) => {
			// Hits only in the first megabyte; no page marker anywhere after them.
			bookText = `${'abcdefghij '.repeat(1000)}${'z'.repeat(chars)}`;
			const start = performance.now();
			const fragments = await textFragments(DB, 'book', 1, {
				terms: 'a b c d e f g h i j',
				column: 'text',
				max_characters: 320,
				max_occurrences: 10,
			});
			expect(fragments).toHaveLength(100);
			return performance.now() - start;
		};
		const best = async (chars: number) =>
			Math.min(
				await timedFragments(chars),
				await timedFragments(chars),
				await timedFragments(chars),
			);
		const small = await best(MAX_SCAN_LENGTH);
		const large = await best(30 * MAX_SCAN_LENGTH);
		// Old: 100 whole-text scans — ~1 s at 30 MB. One prefix pass: the 1 MB cost plus noise
		// (an absolute allowance, so a sub-millisecond control cannot make the bound a coin toss).
		expect(large).toBeLessThan(5 * small + 100);
	});
});
