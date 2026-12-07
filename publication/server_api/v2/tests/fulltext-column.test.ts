/**
 * TODO-110 — an omitted `?column=` is resolved from the TABLE, never the suite name `transcription`.
 *
 * A real publication names its text column by ontology tipo: the transcription is `audiovisual.rsc36`
 * and there is no `transcription` column anywhere. Omitted column: the configured AV transcription
 * column (then `transcription`) when FULLTEXT-indexed, else the sole FULLTEXT column; several → 400
 * listing `fulltext_columns`; none → 422 fulltext-not-configured naming the table only. An explicit
 * unknown column → 400 listing the table's FULLTEXT columns. GET /tables/{table} marks `fulltext`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { avSchema, dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { PROBLEM_TYPE_BASE } from '../src/errors';
import { handleToolCall } from '../src/mcp/tools';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];
const TEXT = 'Antes de la guerra vivíamos en el pueblo.';

/** table → [columns, single-column FULLTEXT indexes]. No table has a `transcription` column. */
const TABLES: Record<string, [string[], string[]]> = {
	audiovisual: [['section_id', 'lang', 'title', 'rsc36'], ['rsc36']],
	interview: [['section_id', 'lang', 'title', 'rsc85'], []],
	zz_ft_multi: [
		['section_id', 'abstract', 'body'],
		['abstract', 'body'],
	],
	zz_ft_sole: [['section_id', 'body'], ['body']],
	zz_ft_unindexed: [['section_id', 'rsc36'], []],
};

const statements: string[] = [];

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	const s = sql.replace(/\s+/g, ' ');
	statements.push(s);
	const table = TABLES[String(params[0])];
	if (s.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return table
			? table[0].map((name) => ({
					COLUMN_NAME: name,
					DATA_TYPE: name === 'rsc36' ? 'mediumtext' : 'varchar',
				}))
			: [];
	}
	if (s.includes('INFORMATION_SCHEMA.STATISTICS') && s.includes("INDEX_TYPE = 'FULLTEXT'")) {
		return table ? table[1].map((name) => ({ INDEX_NAME: `ft_${name}`, COLUMN_NAME: name })) : [];
	}
	if (s.includes('INFORMATION_SCHEMA')) return [];
	if (s.includes('COUNT(')) return [{ total: 1 }] as DbRow[];
	return [
		{ section_id: 1, lang: 'lg-spa', title: 't', rsc36: TEXT, body: TEXT, relevance: 1 },
	] as DbRow[];
}

beforeAll(() => {
	invalidateSchemaCache();
	__setTestDbExecute(seam);
});
afterAll(() => __setTestDbExecute(null));
afterEach(() => {
	invalidateSchemaCache();
	statements.length = 0;
});

const get = (path: string) =>
	handler(
		new Request(`http://localhost/${DB}/tables/${path}`, {
			headers: { 'x-forwarded-for': '198.18.12.1' },
		}),
	);

type Problem = {
	type: string;
	status: number;
	detail: string;
	table?: string;
	fulltext_columns?: string[];
};

test('the publication under test names its transcription rsc36', () => {
	expect(avSchema.transcriptionColumn).toBe('rsc36');
});

describe('omitted column resolves from the table', () => {
	test('search uses rsc36', async () => {
		const res = await get('audiovisual/search?q=guerra');
		expect(res.status).toBe(200);
		expect(statements.some((s) => s.includes('MATCH(`rsc36`)'))).toBe(true);
		const body = (await res.json()) as { data: Array<{ fragments: unknown[] }> };
		expect(body.data[0].fragments.length).toBeGreaterThan(0);
	});

	test('text fragments use rsc36', async () => {
		const res = await get('audiovisual/records/1/fragments?terms=guerra');
		expect(res.status).toBe(200);
		expect(statements.some((s) => s.includes('SELECT `rsc36` FROM `audiovisual`'))).toBe(true);
		expect(((await res.json()) as { data: unknown[] }).data.length).toBe(1);
	});

	test('the sole FULLTEXT column is the default when no preferred name is indexed', async () => {
		expect((await get('zz_ft_sole/search?q=guerra')).status).toBe(200);
		expect(statements.some((s) => s.includes('MATCH(`body`)'))).toBe(true);
	});

	test('MCP fulltext_search and get_text_fragment resolve the same way', async () => {
		const search = await handleToolCall('fulltext_search', {
			db: DB,
			table: 'audiovisual',
			q: 'guerra',
		});
		expect(search.content[0].text).not.toStartWith('Error:');
		const fragments = await handleToolCall('get_text_fragment', {
			db: DB,
			table: 'audiovisual',
			section_id: 1,
			terms: 'guerra',
		});
		expect(fragments.content[0].text).not.toStartWith('Error:');
		const none = await handleToolCall('fulltext_search', {
			db: DB,
			table: 'interview',
			q: 'guerra',
		});
		expect(none.content[0].text).toBe(
			'Error: Table "interview" has no FULLTEXT-indexed text column; fulltext is not configured on it',
		);
		expect(statements.some((s) => s.includes('MATCH(`rsc36`)'))).toBe(true);
		expect(statements.some((s) => s.includes('SELECT `rsc36` FROM `audiovisual`'))).toBe(true);
	});
});

test('fragments fall back to an existing, non-indexed rsc36; search on it stays 422', async () => {
	const res = await get('zz_ft_unindexed/records/1/fragments?terms=guerra');
	expect(res.status).toBe(200);
	expect(statements.some((s) => s.includes('SELECT `rsc36` FROM `zz_ft_unindexed`'))).toBe(true);
	const search = await get('zz_ft_unindexed/search?q=guerra');
	expect(search.status).toBe(422);
	expect(((await search.json()) as Problem).type).toBe(
		`${PROBLEM_TYPE_BASE}fulltext-not-configured`,
	);
});

describe('no text column → 422, never a 400 blaming an unsent column', () => {
	for (const path of ['interview/search?q=guerra', 'interview/records/1/fragments?terms=guerra']) {
		test(path, async () => {
			const res = await get(path);
			expect(res.status).toBe(422);
			const body = (await res.json()) as Problem;
			expect(body.type).toBe(`${PROBLEM_TYPE_BASE}fulltext-not-configured`);
			expect(body.table).toBe('interview');
			expect(body.detail).toContain('"interview"');
			expect(body.detail).not.toContain('transcription');
			expect(body.detail).not.toContain('Unknown column');
		});
	}
});

describe('400s list the FULLTEXT columns', () => {
	test('explicit unknown column', async () => {
		const res = await get('audiovisual/search?q=guerra&column=transcription');
		expect(res.status).toBe(400);
		const body = (await res.json()) as Problem;
		expect(body.type).toBe(`${PROBLEM_TYPE_BASE}validation-error`);
		expect(body.fulltext_columns).toEqual(['rsc36']);
		expect(body.detail).toContain('Unknown column "transcription"');
		expect(body.detail).toContain('rsc36');
	});

	test('ambiguous: several FULLTEXT columns, none preferred', async () => {
		for (const path of [
			'zz_ft_multi/search?q=guerra',
			'zz_ft_multi/records/1/fragments?terms=guerra',
		]) {
			const res = await get(path);
			expect(res.status).toBe(400);
			const body = (await res.json()) as Problem;
			expect(body.fulltext_columns).toEqual(['abstract', 'body']);
			expect(body.detail).not.toContain('Unknown column');
			expect(body.detail).toContain('?column=');
		}
		expect((await get('zz_ft_multi/search?q=guerra&column=body')).status).toBe(200);
	});
});

test('GET /tables/{table} marks the FULLTEXT column', async () => {
	const res = await get('audiovisual');
	expect(res.status).toBe(200);
	const { data } = (await res.json()) as {
		data: { columns: Array<{ name: string; fulltext: boolean }> };
	};
	expect(data.columns.filter((c) => c.fulltext).map((c) => c.name)).toEqual(['rsc36']);
	expect(data.columns.every((c) => typeof c.fulltext === 'boolean')).toBe(true);
});
