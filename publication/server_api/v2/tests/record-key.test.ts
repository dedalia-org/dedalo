/**
 * RCZ-201 — the `section_id` record key is proven before a door reads rows by it.
 *
 * RCY-273 proved every client COLUMN a statement interpolates; the implicit key was never asked.
 * Every native publication has a table without it — `publication_schema` (`id`, `data`), listed
 * by GET /{db}/tables — so a by-id read there was MariaDB 1054: a logged 500 any anonymous caller
 * could mint (and a column-cache drop per try). Each door now asks the cached schema first:
 *   - the record doors (record, text/AV fragments): 404, the record cannot exist;
 *   - a CALLER-named resolve target (forward, `table.<non-key column>`, explicit inverse): 400;
 *   - a DATA-named one (an `auto` link, the `true` inverse map): dropped, like an unpublished table.
 * The seam answers any statement that names `section_id` on that table with a 1054, as MariaDB
 * does: none may be sent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { handleToolCall } from '../src/mcp/tools';
import { invalidatePublicationSchemaCache } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0] as string;
const SRC = 'zz_rk_src';
const KEYLESS = 'publication_schema';
const autoLink = (table: string, id: number) => JSON.stringify({ table, section_id: id });

const TABLES: Record<string, Record<string, unknown>[]> = {
	[SRC]: [
		{
			section_id: 1,
			rel: '[1]',
			link: autoLink(KEYLESS, 1),
			dd_relations: JSON.stringify([{ section_tipo: 'zztipo1', section_id: 1 }]),
		},
	],
	[KEYLESS]: [{ id: 1, data: JSON.stringify({ dd_relations: { zztipo1: KEYLESS } }) }],
};

/** Statements that named `section_id` on the key-less table — each one a 1054 in production. */
let keylessByKey: string[] = [];

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return Object.keys(TABLES[String(params[0])]?.[0] ?? {}).map((name) => ({
			COLUMN_NAME: name,
			DATA_TYPE: name === 'section_id' || name === 'id' ? 'int' : 'mediumtext',
		}));
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	const table = /FROM `(\w+)`/.exec(sql)?.[1] ?? '';
	if (table === KEYLESS && sql.includes('section_id')) {
		keylessByKey.push(sql);
		throw Object.assign(new Error("Unknown column 'section_id' in 'WHERE'"), { errno: 1054 });
	}
	if (/COUNT\(/i.test(sql)) return [{ total: TABLES[table]?.length ?? 0 }] as DbRow[];
	return structuredClone(TABLES[table] ?? []) as DbRow[];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => {
	__setTestDbExecute(null);
	invalidateSchemaCache();
	invalidatePublicationSchemaCache(); // this seam's map must not answer another file's `true`
});
beforeEach(() => {
	keylessByKey = [];
	invalidateSchemaCache();
});

const headers = { 'x-forwarded-for': '198.18.201.1' };
const get = (path: string) => handler(new Request(`http://localhost/${DB}${path}`, { headers }));
const enc = (map: Record<string, string>) => encodeURIComponent(JSON.stringify(map));

describe('RCZ-201: the record doors answer 404 for a table whose records have no id', () => {
	const doors: Array<[string, string]> = [
		['record', `/tables/${KEYLESS}/records/1`],
		['text fragments', `/tables/${KEYLESS}/records/1/fragments?terms=x&column=data`],
	];
	for (const [name, path] of doors) {
		test(`${name}: 404, no statement by section_id`, async () => {
			const res = await get(path);
			expect(res.status).toBe(404);
			expect(((await res.json()) as { detail: string }).detail).toContain('no section_id');
			expect(keylessByKey).toHaveLength(0);
		});
	}

	test('MCP get_record: the same refusal, no statement by section_id', async () => {
		const result = await handleToolCall('get_record', { db: DB, table: KEYLESS, section_id: 1 });
		expect(result.content[0]?.text).toContain('no section_id');
		expect(keylessByKey).toHaveLength(0);
	});

	test('control: a keyed table still answers its record', async () => {
		const res = await get(`/tables/${SRC}/records/1`);
		expect(res.status).toBe(200);
	});
});

describe('RCZ-201: a caller-named resolve target without the key is the caller’s 400', () => {
	const cases: Array<[string, string]> = [
		['forward', `resolve_relations=${enc({ rel: KEYLESS })}`],
		['forward, non-key column', `resolve_relations=${enc({ rel: `${KEYLESS}.data` })}`],
		['explicit inverse', `resolve_inverse_relations=${enc({ zztipo1: KEYLESS })}`],
	];
	for (const [name, query] of cases) {
		test(`${name}: 400 naming the table, no statement by section_id`, async () => {
			const res = await get(`/tables/${SRC}/records?${query}`);
			expect(res.status).toBe(400);
			expect(((await res.json()) as { detail: string }).detail).toContain(
				`"${KEYLESS}" has no section_id`,
			);
			expect(keylessByKey).toHaveLength(0);
		});
	}
});

describe('RCZ-201: a data-named target without the key is dropped (rule 2), never a 500', () => {
	test('an auto link into it resolves to nothing', async () => {
		const res = await get(`/tables/${SRC}/records?resolve_relations=${enc({ link: 'auto' })}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { data: Array<{ link: unknown }> };
		expect(body.data[0]?.link).toEqual([]);
		expect(keylessByKey).toHaveLength(0);
	});

	test('the publication’s own inverse map pointing at it: the locator is dropped', async () => {
		const res = await get(`/tables/${SRC}/records?resolve_inverse_relations=true`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { data: Array<{ dd_relations: unknown }> };
		expect(body.data[0]?.dd_relations).toEqual([]);
		expect(keylessByKey).toHaveLength(0);
	});
});
