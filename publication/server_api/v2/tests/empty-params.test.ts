/**
 * RCZ-202 — an EMPTY request parameter is an ABSENT one, at every door (the RCY-350 class).
 *
 * `z.coerce.number()` reads '' as 0 and `.default()` fires on undefined only, so `?limit=`
 * (a website form's empty page-size field, a /batch `"limit": ""`, an MCP `limit: ""`) was the
 * count-only limit 0 — a silent 200 `data: []` — and `?tag_id=` asked for tag 0 (404) instead of
 * the whole transcription. Gated as a CENSUS: every bounded parameter (BOUNDED_PARAMETERS),
 * through every door schema that declares it, answers for '' and '  ' exactly what it answers
 * when the parameter is absent; then the wire, through the HTTP chain, /batch and MCP.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { handler } from '../src/app';
import { config, dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { handleToolCall } from '../src/mcp/tools';
import { invalidateSchemaCache } from '../src/services/schema.service';
import {
	avFragmentsQuerySchema,
	avIndexationParamsSchema,
	BOUNDED_PARAMETERS,
	fragmentsQuerySchema,
	fulltextQuerySchema,
	listRecordsQuerySchema,
	withoutBlankValues,
} from '../src/validators';

const DB = dbNames[0] as string;

/** Each request door's schema, with the minimal valid params and the bounded names it declares. */
const DOORS = [
	{ name: 'list', schema: listRecordsQuerySchema, base: {}, keys: ['limit', 'offset'] },
	{ name: 'search', schema: fulltextQuerySchema, base: { q: 'x' }, keys: ['q', 'limit', 'offset'] },
	{
		name: 'fragments',
		schema: fragmentsQuerySchema,
		base: { terms: 'x' },
		keys: ['terms', 'max_characters', 'max_occurrences'],
	},
	{
		name: 'av-fragments',
		schema: avFragmentsQuerySchema,
		base: { terms: 'x' },
		keys: ['terms', 'max_characters', 'max_occurrences'],
	},
	{
		name: 'av-indexation',
		schema: avIndexationParamsSchema,
		base: { section_id: '1' },
		keys: ['section_id', 'section_tipo', 'component_tipo', 'tag_id', 'tc_in', 'tc_out', 'lang'],
	},
] as const;

/** A parse as comparable data: the value, or the paths of the issues. */
function outcome(schema: { safeParse: (v: unknown) => unknown }, params: Record<string, unknown>) {
	const result = schema.safeParse(params) as
		| { success: true; data: unknown }
		| { success: false; error: { issues: Array<{ path: PropertyKey[] }> } };
	return result.success
		? { data: result.data }
		: { issues: result.error.issues.map((issue) => issue.path.join('.')) };
}

describe('RCZ-202: a blank bounded parameter answers what its absence answers, at every door schema', () => {
	test('the census covers every bounded parameter', () => {
		const covered = new Set(DOORS.flatMap((door) => [...door.keys]));
		expect([...covered].sort() as string[]).toEqual(Object.keys(BOUNDED_PARAMETERS).sort());
	});

	for (const door of DOORS) {
		for (const key of door.keys) {
			test(`${door.name}: ${key}='' and '  ' = ${key} absent`, () => {
				const absent = { ...door.base } as Record<string, unknown>;
				delete absent[key];
				const expected = outcome(door.schema, absent);
				for (const blank of ['', '  ']) {
					expect(outcome(door.schema, { ...door.base, [key]: blank })).toEqual(expected);
				}
			});
		}
	}

	test('the defaults the rule restores: limit 100, offset 0, no tag (whole transcription)', () => {
		expect(listRecordsQuerySchema.parse({ limit: '', offset: ' ' })).toMatchObject({
			limit: 100,
			offset: 0,
		});
		const av = avIndexationParamsSchema.parse({ section_id: '84', tag_id: '' });
		expect(av.section_id).toBe(84);
		expect(av.tag_id).toBeUndefined();
		// floor: a real value is still read, and 0 stays a real count-only request
		expect(listRecordsQuerySchema.parse({ limit: '0' }).limit).toBe(0);
		expect(avIndexationParamsSchema.parse({ section_id: '84', tag_id: '7' }).tag_id).toBe(7);
	});

	test('withoutBlankValues drops blank strings only', () => {
		expect(withoutBlankValues({ a: '', b: ' \t', c: '0', d: 0, e: false, f: ['', 'x'] })).toEqual({
			c: '0',
			d: 0,
			e: false,
			f: ['', 'x'],
		});
		expect(withoutBlankValues(null)).toBeNull();
	});
});

describe('RCZ-202 on the wire: ?limit= is the default page, not a count-only answer', () => {
	async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
		if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
			return params[0] === 'pages' ? [{ COLUMN_NAME: 'section_id', DATA_TYPE: 'int' }] : [];
		}
		if (sql.includes('INFORMATION_SCHEMA')) return [];
		if (/COUNT\(/i.test(sql)) return [{ total: 3 }] as DbRow[];
		return [{ section_id: 1 }, { section_id: 2 }, { section_id: 3 }] as DbRow[];
	}
	beforeAll(() => __setTestDbExecute(seam));
	afterAll(() => {
		__setTestDbExecute(null);
		invalidateSchemaCache();
	});
	const headers = { 'x-forwarded-for': '198.18.202.1' };
	type Page = { data: unknown[]; pagination?: { limit: number } };

	test('GET ?limit=&offset=: the rows, under the default limit', async () => {
		const res = await handler(
			new Request(`http://localhost/${DB}/tables/pages/records?limit=&offset=`, { headers }),
		);
		expect(res.status).toBe(200);
		const page = (await res.json()) as Page;
		expect(page.data).toHaveLength(3);
		expect(page.pagination?.limit).toBe(100);
	});

	test('/batch params {"limit": ""}: the same', async () => {
		const res = await handler(
			new Request('http://localhost/batch', {
				method: 'POST',
				headers: { ...headers, 'content-type': 'application/json' },
				body: JSON.stringify({
					queries: [{ id: 'a', path: `/${DB}/tables/pages/records`, params: { limit: '' } }],
				}),
			}),
		);
		const body = (await res.json()) as { results: Array<{ status: number; data: Page }> };
		expect(body.results[0]?.status).toBe(200);
		expect(body.results[0]?.data.data).toHaveLength(3);
	});

	// RDA-421: over the real transport the SDK coerces the arguments before any tool sees them.
	test('POST /mcp tools/call {limit: ""}: the same, alone and in a JSON-RPC batch', async () => {
		const call = {
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: 'search_records', arguments: { db: DB, table: 'pages', limit: '' } },
		};
		for (const body of [call, [call]]) {
			const res = await handler(
				new Request(`http://localhost${config.MCP_PATH}`, {
					method: 'POST',
					headers: {
						...headers,
						'content-type': 'application/json',
						accept: 'application/json, text/event-stream',
					},
					body: JSON.stringify(body),
				}),
			);
			const message = JSON.parse(/^data: (.*)$/m.exec(await res.text())?.[1] ?? '{}') as {
				result: { content: { text: string }[] };
			};
			expect((JSON.parse(message.result.content[0]?.text as string) as Page).data).toHaveLength(3);
		}
	});

	test('MCP search_records {limit: ""}: the same', async () => {
		const result = await handleToolCall('search_records', { db: DB, table: 'pages', limit: '' });
		const page = JSON.parse(result.content[0]?.text as string) as Page;
		expect(page.data).toHaveLength(3);
	});
});
