/**
 * TODO-111 — unknown columns are a 400 that LISTS them all, with the table's real columns.
 *
 * v1 ignored unknown `fields`; v2 refuses (a dropped column would render as blanks with no
 * signal). The refusal used to name only the FIRST unknown name, one per round trip; it now
 * carries `unknown_columns` (every unknown name across fields/filter/sort, first-seen order)
 * and `valid_columns` (the table's columns, table order) — on REST, inside /batch and in the
 * MCP sentence. The seam plays the gate's own table (zz_uc_*: the schema cache is process-wide).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { PROBLEM_TYPE_BASE } from '../src/errors';
import { handleToolCall } from '../src/mcp/tools';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];
const TABLE = 'zz_uc_games';
const COLUMNS = ['section_id', 'lang', 'title', 'pdf_resolved', 'pdf_title', 'images'];
const ROWS = [
	{
		section_id: 18,
		lang: 'lg-eng',
		title: 't',
		pdf_resolved: 'a.pdf',
		pdf_title: 'A',
		images: null,
	},
];

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return params[0] === TABLE
			? COLUMNS.map((name) => ({ COLUMN_NAME: name, DATA_TYPE: 'varchar' }))
			: [];
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	if (sql.includes('COUNT(')) return [{ total: ROWS.length }] as DbRow[];
	return structuredClone(ROWS) as DbRow[];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => invalidateSchemaCache());

const get = (query: string) =>
	handler(
		new Request(`http://localhost/${DB}/tables/${TABLE}/${query}`, {
			headers: { 'x-forwarded-for': '198.18.11.1' },
		}),
	);

type Problem = {
	type: string;
	status: number;
	detail: string;
	unknown_columns: string[];
	valid_columns: string[];
};

describe('REST', () => {
	test('record: every unknown field listed, with the valid columns', async () => {
		const res = await get('records/18?fields=section_id,pdf,imagen');
		expect(res.status).toBe(400);
		const body = (await res.json()) as Problem;
		expect(body.type).toBe(`${PROBLEM_TYPE_BASE}validation-error`);
		expect(body.unknown_columns).toEqual(['pdf', 'imagen']);
		expect(body.valid_columns).toEqual(COLUMNS);
		expect(body.detail).toBe(`Unknown column(s) "pdf", "imagen" in table "${TABLE}"`);
	});

	test('list: fields, filter and sort unknowns all listed, deduped, first-seen order', async () => {
		const res = await get('records?fields=section_id,pdf,title&filter[imagen]=x&sort=-pdf,autor');
		expect(res.status).toBe(400);
		const body = (await res.json()) as Problem;
		expect(body.unknown_columns).toEqual(['pdf', 'imagen', 'autor']);
		expect(body.valid_columns).toEqual(COLUMNS);
	});

	test('all-valid fields still succeed', async () => {
		const res = await get('records/18?fields=section_id,pdf_title');
		expect(res.status).toBe(200);
		expect(((await res.json()) as { data: unknown[] }).data.length).toBe(1);
		expect(
			(await get('records?fields=section_id,title&sort=-section_id&filter[pdf_title]=A')).status,
		).toBe(200);
	});
});

test('POST /batch: the mixed-field sub-query is a 400 with both lists, its sibling 200', async () => {
	const res = await handler(
		new Request('http://localhost/batch', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.18.11.2' },
			body: JSON.stringify({
				queries: [
					{
						id: 'ok',
						path: `/${DB}/tables/${TABLE}/records/18`,
						params: { fields: 'section_id,pdf_title' },
					},
					{
						id: 'bad',
						path: `/${DB}/tables/${TABLE}/records`,
						params: { fields: 'section_id,pdf,imagen' },
					},
				],
			}),
		}),
	);
	expect(res.status).toBe(200);
	const { results } = (await res.json()) as {
		results: { id: string; status: number; data?: { data: unknown[] }; problem?: Problem }[];
	};
	const [ok, bad] = results;
	expect(ok.status).toBe(200);
	expect(ok.data?.data.length).toBe(1);
	expect(bad.status).toBe(400);
	expect(bad.problem?.unknown_columns).toEqual(['pdf', 'imagen']);
	expect(bad.problem?.valid_columns).toEqual(COLUMNS);
});

test('MCP: the sentence names every unknown column', async () => {
	const result = (await handleToolCall('get_record', {
		db: DB,
		table: TABLE,
		section_id: 18,
		fields: 'section_id,pdf,imagen',
	})) as { content: { text: string }[] };
	expect(result.content[0].text).toBe(
		`Error: Unknown column(s) "pdf", "imagen" in table "${TABLE}"`,
	);
});
