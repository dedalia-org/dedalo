/**
 * RCY-279 — resolve_relations nests to MAX_RESOLVE_DEPTH (3) levels, as documented, or refuses.
 *
 * A two-dot key (`a.b.c`) was silently NOT resolved: `key.split('.', 2)` dropped the third
 * segment, the nested step filtered on a column literally named "b.c", and the recursion passed
 * `{}` as its deep keys — so the middle cell came back as raw ids under a 200, breaking the
 * "loud or dropped, never a raw cell" contract. Now a path is split on EVERY dot, each level
 * hands the rest of the path down, the implied middle prefixes are resolved (each against the
 * same-named table unless the caller named one), and a path deeper than MAX_RESOLVE_DEPTH is a
 * 400 naming the cap.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { dbNames } from '../src/config';
import { MAX_RESOLVE_DEPTH } from '../src/constants';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { ValidationError } from '../src/errors';
import { resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0] as string;

const TABLES: Record<string, Record<string, unknown>[]> = {
	eventos: [
		{
			section_id: 1,
			title: 'event 1',
			documentos: '[10,11]',
			link: JSON.stringify({ table: 'documentos', section_id: 10 }),
		},
	],
	eventos_b: [{ section_id: 5, title: 'event b5', documentos: '[11]' }],
	documentos: [
		{ section_id: 10, title: 'doc 10', image: '[100]' },
		{ section_id: 11, title: 'doc 11', image: '[101]' },
	],
	docs_alt: [{ section_id: 10, title: 'alt 10', image: '[101]' }],
	image: [
		{ section_id: 100, url: '/100.jpg', author: '[7]' },
		{ section_id: 101, url: '/101.jpg', author: '[7]' },
	],
	author: [{ section_id: 7, name: 'Ana' }],
};

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		const rows = TABLES[String(params[0])] ?? [];
		return Object.keys(rows[0] ?? {}).map((name) => ({ COLUMN_NAME: name, DATA_TYPE: 'varchar' }));
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	const table = /FROM `(\w+)`/.exec(sql)?.[1] ?? '';
	// Copies: resolution places rows into the rows it fetched, a shared row would leak between legs.
	return structuredClone(
		(TABLES[table] ?? []).filter((row) => params.map(Number).includes(row.section_id as number)),
	) as DbRow[];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => invalidateSchemaCache());

type Row = Record<string, unknown>;
const holder = () => [{ section_id: 1, eventos: '[1]' }];
const resolve = (map: Record<string, string>) =>
	resolveRelations(DB, holder(), JSON.stringify(map), []);

describe('RCY-279: a path of MAX_RESOLVE_DEPTH segments resolves every level', () => {
	test('the documented depth is 3', () => {
		expect(MAX_RESOLVE_DEPTH).toBe(3);
	});

	test('{"eventos.documentos.image":"image"} — every level resolved, no raw cell left', async () => {
		const [row] = await resolve({ 'eventos.documentos.image': 'image' });
		const evento = (row?.eventos as Row[] | undefined)?.[0] as Row;
		const documentos = evento.documentos as Row[];
		expect(Array.isArray(documentos) && typeof documentos[0] === 'object').toBe(true);
		expect(documentos.map((doc) => doc.title)).toEqual(['doc 10', 'doc 11']);
		expect(documentos.map((doc) => ((doc.image as Row[])[0] as Row).url)).toEqual([
			'/100.jpg',
			'/101.jpg',
		]);
	});

	test('an explicit middle target wins over the implied same-named table', async () => {
		const [row] = await resolve({
			'eventos.documentos': 'docs_alt',
			'eventos.documentos.image': 'image',
		});
		const evento = (row?.eventos as Row[] | undefined)?.[0];
		const documentos = (evento?.documentos ?? []) as Row[];
		expect(documentos.map((doc) => doc.title)).toEqual(['alt 10']);
		const image = (documentos[0]?.image as Row[] | undefined)?.[0];
		expect(image?.url).toBe('/101.jpg');
	});

	test(`a path deeper than ${MAX_RESOLVE_DEPTH} levels is a 400 naming the cap, before any read`, async () => {
		const thrown = await resolve({ 'eventos.documentos.image.author': 'author' }).catch(
			(error: unknown) => error,
		);
		expect(thrown).toBeInstanceOf(ValidationError);
		expect((thrown as Error).message).toContain(String(MAX_RESOLVE_DEPTH));
	});

	test('an empty path segment is a 400, never a silent no-op', async () => {
		for (const key of ['eventos..image', '.eventos', 'eventos.']) {
			expect(await resolve({ [key]: 'image' }).catch((error: unknown) => error)).toBeInstanceOf(
				ValidationError,
			);
		}
	});
});

describe('RCZ-173: an `auto` level descends like any other', () => {
	const autoLink = (table: string, id: number) => JSON.stringify({ table, section_id: id });

	test('{"link":"auto","link.documentos":"documentos"} — the linked rows of EVERY table resolve their documentos', async () => {
		const holders = [
			{ section_id: 1, link: autoLink('eventos', 1) },
			{ section_id: 2, link: autoLink('eventos_b', 5) },
		];
		const rows = await resolveRelations(
			DB,
			holders,
			JSON.stringify({ link: 'auto', 'link.documentos': 'documentos' }),
			[],
		);
		const titles = rows.map((row) =>
			((row.link as Row[])[0]?.documentos as Row[]).map((doc) => doc.title),
		);
		expect(titles).toEqual([['doc 10', 'doc 11'], ['doc 11']]);
	});

	test('nested {"eventos.link":"auto","eventos.link.image":"image"} — the level under the auto one resolves', async () => {
		const [row] = await resolve({ 'eventos.link': 'auto', 'eventos.link.image': 'image' });
		const evento = (row?.eventos as Row[] | undefined)?.[0] as Row;
		const linked = (evento.link as Row[])[0] as Row;
		expect(linked.title).toBe('doc 10');
		expect(((linked.image as Row[])[0] as Row).url).toBe('/100.jpg');
	});
});
