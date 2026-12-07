/**
 * TODO-101 — relation resolution honours the request `lang`, at EVERY nesting level.
 *
 * THE BUG. fetchRowsByIds read `WHERE section_id IN (…)` with no language predicate, so a
 * `lang=lg-spa` request got every language variant of each related record merged into one
 * array (each locator twice or three times; a consumer picking `[0]` showed the wrong
 * language) — top-level and nested (`a.b`) relations alike, forward and inverse.
 *
 * Driven through the real services with a seam playing the published tables, which
 * applies the statement's own `section_id IN (…)` and `lang = ?` predicates:
 *   casos  (section_id, lang, eventos, dd_relations) — the requested record
 *   eventos(section_id, lang, title, docs)           — first-level target, 2 variants
 *   docs   (section_id, lang, title)                  — nested target, 3 variants
 *   terms  (section_id, term)                         — monolingual target (no lang column)
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { getRecord } from '../src/services/records.service';
import { resolveInverseRelations, resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];
const LANGS2 = ['lg-eng', 'lg-spa'];
const LANGS3 = ['lg-cat', 'lg-eng', 'lg-spa'];

const TABLES: Record<string, Record<string, unknown>[]> = {
	casos: LANGS2.map((lang) => ({
		section_id: 6,
		lang,
		eventos: '[39,16]',
		dd_relations: JSON.stringify([{ section_tipo: 'rsc1', section_id: 16 }]),
	})),
	eventos: [39, 16].flatMap((id) =>
		LANGS2.map((lang) => ({ section_id: id, lang, title: `${id}-${lang}`, docs: '[135]' })),
	),
	docs: LANGS3.map((lang) => ({ section_id: 135, lang, title: `135-${lang}` })),
	terms: [{ section_id: 1, term: 'Valencia' }],
};

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		const rows = TABLES[String(params[0])] ?? [];
		return Object.keys(rows[0] ?? {}).map((name) => ({ COLUMN_NAME: name, DATA_TYPE: 'varchar' }));
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	const table = /FROM `(\w+)`/.exec(sql)?.[1] ?? '';
	const rows = TABLES[table] ?? [];
	const inList = /`section_id` IN \(([?,]+)\)/.exec(sql);
	const ids = inList
		? params.slice(0, inList[1].split(',').length)
		: params.filter((p) => typeof p === 'number');
	const lang = params.find((p) => typeof p === 'string' && p.startsWith('lg-'));
	return rows.filter(
		(row) => ids.includes(row.section_id as number) && (lang === undefined || row.lang === lang),
	) as DbRow[];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => invalidateSchemaCache());

const langsOf = (cell: unknown) => (cell as Record<string, unknown>[]).map((row) => row.lang);
const idsOf = (cell: unknown) => (cell as Record<string, unknown>[]).map((row) => row.section_id);

describe('resolve_relations honours lang (TODO-101)', () => {
	test('top level: one row per locator, in the requested language', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: '[39,16]' }],
			'{"eventos":"eventos"}',
			[],
			'lg-spa',
		);
		expect(idsOf(row.eventos).sort()).toEqual([16, 39]);
		expect(langsOf(row.eventos)).toEqual(['lg-spa', 'lg-spa']);
	});

	test('nested (relation.child): every level narrowed, one row per locator', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: '[39]' }],
			'{"eventos":"eventos","eventos.docs":"docs"}',
			[],
			'lg-spa',
		);
		const [evento] = row.eventos as Record<string, unknown>[];
		expect(evento.lang).toBe('lg-spa');
		expect(langsOf(evento.docs)).toEqual(['lg-spa']);
	});

	test('implicit nested prefix (only the dotted key) is narrowed too', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: '[39]' }],
			'{"eventos.docs":"docs"}',
			[],
			'lg-eng',
		);
		const [evento] = row.eventos as Record<string, unknown>[];
		expect(langsOf(row.eventos)).toEqual(['lg-eng']);
		expect(langsOf(evento.docs)).toEqual(['lg-eng']);
	});

	test('without lang every variant comes back (unchanged contract)', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: '[39]' }],
			'{"eventos":"eventos","eventos.docs":"docs"}',
			[],
		);
		expect(langsOf(row.eventos).sort()).toEqual(LANGS2);
		expect(langsOf((row.eventos as Record<string, unknown>[])[0].docs).sort()).toEqual(LANGS3);
	});

	test('an empty lang (MCP has no pattern) narrows nothing, as at the top level', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, eventos: '[39]' }],
			'{"eventos":"eventos"}',
			[],
			'',
		);
		expect(langsOf(row.eventos).sort()).toEqual(LANGS2);
	});

	test('a monolingual target (no lang column) still resolves under lang', async () => {
		const [row] = await resolveRelations(
			DB,
			[{ section_id: 6, place: '[1]' }],
			'{"place":"terms"}',
			[],
			'lg-spa',
		);
		expect(row.place).toEqual([{ section_id: 1, term: 'Valencia' }]);
	});

	test('auto link and inverse relations are narrowed', async () => {
		const link = JSON.stringify({ table: 'docs', section_id: 135 });
		const [auto] = await resolveRelations(
			DB,
			[{ section_id: 6, link }],
			'{"link":"auto"}',
			[],
			'lg-eng',
		);
		expect(langsOf(auto.link)).toEqual(['lg-eng']);

		const [inv] = await resolveInverseRelations(
			DB,
			[{ section_id: 6, dd_relations: TABLES.casos[0].dd_relations }],
			'{"rsc1":"eventos"}',
			'lg-spa',
		);
		expect(langsOf(inv.dd_relations)).toEqual(['lg-spa']);
	});

	test('getRecord threads the request lang into resolution', async () => {
		const { rows } = await getRecord(DB, 'casos', 6, {
			lang: 'lg-spa',
			resolve_relations: '{"eventos":"eventos","eventos.docs":"docs"}',
			resolve_inverse_relations: '{"rsc1":"eventos"}',
		});
		expect(rows).toHaveLength(1);
		expect(langsOf(rows[0].eventos)).toEqual(['lg-spa', 'lg-spa']);
		for (const evento of rows[0].eventos as Record<string, unknown>[]) {
			expect(langsOf(evento.docs)).toEqual(['lg-spa']);
		}
		expect(langsOf(rows[0].dd_relations)).toEqual(['lg-spa']);
	});
});
