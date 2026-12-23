/**
 * TODO-107 — relation resolution keeps the STORED locator order, and reads each column once.
 *
 * THE BUG. resolveColumn returned whatever `SELECT … WHERE section_id IN (…)` produced (no
 * ORDER BY: effectively section_id ascending), so a case whose `eventos` cell is
 * ["39","16","49","48","17"] came back [16,17,39,48,49] — the editorial sequence (a case
 * timeline, a document order) silently re-sorted. And it ran one statement per (row, column).
 *
 * The seam plays the published tables and answers in ASCENDING section_id order, as the
 * database did, applying the statement's own `section_id IN (…)` and `lang = ?` predicates.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { dbNames } from '../src/config';
import { MAX_RESOLVE_ROWS } from '../src/constants';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import type { ResolveNotice } from '../src/services/resolve.service';
import { resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];
const LANGS = ['lg-eng', 'lg-spa'];
const EVENT_IDS = [16, 17, 39, 48, 49, ...Array.from({ length: 60 }, (_, i) => 100 + i)];

const TABLES: Record<string, Record<string, unknown>[]> = {
	eventos: EVENT_IDS.flatMap((id) =>
		LANGS.map((lang) => ({ section_id: id, lang, title: `${id}-${lang}`, docs: '[3,1,2]' })),
	),
	largos: [{ section_id: 1, docs: JSON.stringify(Array.from({ length: 60 }, (_, i) => i + 1)) }],
	docs: [1, 2, 3].flatMap((id) => LANGS.map((lang) => ({ section_id: id, lang }))),
};

let reads: string[] = [];

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		const rows = TABLES[String(params[0])] ?? [];
		return Object.keys(rows[0] ?? {}).map((name) => ({ COLUMN_NAME: name, DATA_TYPE: 'varchar' }));
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	const table = /FROM `(\w+)`/.exec(sql)?.[1] ?? '';
	reads.push(table);
	const inList = /`section_id` IN \(([?,]+)\)/.exec(sql);
	const ids = params.slice(0, inList ? inList[1].split(',').length : 0);
	const lang = params.find((p) => typeof p === 'string' && p.startsWith('lg-'));
	return (TABLES[table] ?? [])
		.filter((row) => ids.includes(row.section_id) && (lang === undefined || row.lang === lang))
		.sort((a, b) => (a.section_id as number) - (b.section_id as number)) as DbRow[];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
beforeEach(() => {
	reads = [];
});
afterEach(() => invalidateSchemaCache());

type Row = Record<string, unknown>;
const idsOf = (cell: unknown) => (cell as Row[]).map((row) => row.section_id);

describe('resolve_relations keeps the stored order (TODO-107)', () => {
	test('the reported repro: a non-ascending cell comes back in its own order, one per id', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: '["39","16","49","48","17"]' }],
			'{"eventos":"eventos"}',
			[],
			'lg-spa',
		);
		expect(idsOf(row.eventos)).toEqual([39, 16, 49, 48, 17]);
		expect((row.eventos as Row[]).every((r) => r.lang === 'lg-spa')).toBe(true);
	});

	test('a duplicate id resolves once at its first position; a missing id drops without reordering', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: [48, 999, 16, '48', { section_id: 48 }, 17] }],
			'{"eventos":"eventos"}',
			[],
			'lg-eng',
		);
		expect(idsOf(row.eventos)).toEqual([48, 16, 17]);
	});

	test('without lang every variant of an id sits at that id position', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: '[39,16]' }],
			'{"eventos":"eventos"}',
			[],
		);
		expect((row.eventos as Row[]).map((r) => r.title)).toEqual([
			'39-lg-eng',
			'39-lg-spa',
			'16-lg-eng',
			'16-lg-spa',
		]);
	});

	test('nested level keeps its own order too', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: '[49,16]' }],
			'{"eventos.docs":"docs"}',
			[],
			'lg-spa',
		);
		expect(idsOf(row.eventos)).toEqual([49, 16]);
		for (const evento of row.eventos as Row[]) expect(idsOf(evento.docs)).toEqual([3, 1, 2]);
	});

	test('one read per column across the page, not one per row', async () => {
		const rows = await resolveRelations(
			DB,
			[
				{ section_id: 1, eventos: '[49,16]' },
				{ section_id: 2, eventos: '[17,49]' },
				{ section_id: 3, eventos: 'not a relation' },
				{ section_id: 4 },
			],
			'{"eventos":"eventos","eventos.docs":"docs"}',
			[],
			'lg-spa',
		);
		expect(reads).toEqual(['eventos', 'docs']);
		expect(idsOf(rows[0].eventos)).toEqual([49, 16]);
		expect(idsOf(rows[1].eventos)).toEqual([17, 49]);
		expect(rows[2].eventos).toBe('not a relation');
		expect('eventos' in rows[3]).toBe(false);
	});

	test('auto links: one read per table, each row its own row, an unpublished table resolves to [] (TODO-109)', async () => {
		const link = (table: string, id: number) => JSON.stringify({ table, section_id: id });
		const rows = await resolveRelations(
			DB,
			[
				{ section_id: 1, link: link('eventos', 49) },
				{ section_id: 2, link: link('docs', 1) },
				{ section_id: 3, link: link('eventos', 16) },
				{ section_id: 4, link: link('nope', 1) },
			],
			'{"link":"auto"}',
			[],
			'lg-spa',
		);
		expect(reads.sort()).toEqual(['docs', 'eventos']); // `nope` was never read
		expect((rows[0].link as Row[]).map((r) => r.title)).toEqual(['49-lg-spa']);
		expect(rows[1].link).toEqual([{ section_id: 1, lang: 'lg-spa' }]);
		expect(idsOf(rows[2].link)).toEqual([16]);
		expect(rows[3].link).toEqual([]);
	});

	test('auto links: a read failing on an existing table fails the request (TODO-109)', async () => {
		__setTestDbExecute(async (db, sql, params) => {
			if (/FROM `docs`/.test(sql)) throw new Error('driver could not decode a value');
			return seam(db, sql, params);
		});
		try {
			await expect(
				resolveRelations(
					DB,
					[
						{ section_id: 1, link: JSON.stringify({ table: 'eventos', section_id: 49 }) },
						{ section_id: 2, link: JSON.stringify({ table: 'docs', section_id: 1 }) },
					],
					'{"link":"auto"}',
					[],
				),
			).rejects.toMatchObject({
				status: 500,
				extensions: { relation: { path: 'link', target: 'auto:docs' } },
			});
		} finally {
			__setTestDbExecute(seam);
		}
	});

	test('a batch wider than MAX_RESOLVE_ROWS is read in bounded chunks, order intact', async () => {
		const many = EVENT_IDS.slice(5).reverse();
		const rows = await resolveRelations(
			DB,
			[
				{ section_id: 1, eventos: JSON.stringify(many.slice(0, 40)) },
				{ section_id: 2, eventos: JSON.stringify(many.slice(20)) },
			],
			'{"eventos":"eventos"}',
			[],
			'lg-eng',
		);
		expect(reads).toEqual(['eventos', 'eventos']); // 60 distinct ids, 50 per statement
		expect(idsOf(rows[0].eventos)).toEqual(many.slice(0, 40));
		expect(idsOf(rows[1].eventos)).toEqual(many.slice(20));
		expect(MAX_RESOLVE_ROWS).toBe(50);
	});

	test('a cell over MAX_RESOLVE_ROWS is cut and the cut is said, one notice per path (RDA-788)', async () => {
		const ids = EVENT_IDS.slice(5); // 60 distinct ids
		const notices: ResolveNotice[] = [];
		const page = [ids, ids, ids.slice(0, 3)].map((cell, i) => ({
			section_id: i,
			eventos: JSON.stringify([...cell, ...cell]),
		}));
		const rows = await resolveRelations(DB, page, '{"eventos":"eventos"}', notices, 'lg-eng');
		expect(rows.map((row) => idsOf(row.eventos).length)).toEqual([50, 50, 3]); // a repeated id is not an omitted one
		expect(notices).toEqual([
			expect.objectContaining({
				code: 'resolve.truncated',
				column: 'eventos',
				records: 2,
				omitted: 20,
			}),
		]);

		const nested: ResolveNotice[] = [];
		await resolveRelations(
			DB,
			[{ section_id: 1, l: '[1]' }],
			'{"l":"largos","l.docs":"docs"}',
			nested,
			'lg-eng',
		);
		expect(nested).toEqual([
			expect.objectContaining({
				code: 'resolve.truncated',
				column: 'l.docs',
				records: 1,
				omitted: 10,
			}),
		]);
	});
});
