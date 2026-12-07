/**
 * A relation cell's ids are TYPED BY THE COLUMN they are matched against
 * (resolve.service.ts relationIdsOf).
 *
 * THE BUG. Every entry went through Number(), whatever the target: a `table.column`
 * relation on a textual key — a thesaurus `term_id` such as "es1_23" — became NaN and was
 * filtered out, so the column never resolved (the cell came back untouched); and a
 * non-numeric `section_id` entry, in the link (`auto`) case, was bound as NaN.
 *
 * Driven through resolveRelations with a seam playing the published tables:
 *   `terms` (term_id VARCHAR, UNIQUE) and `objs` (section_id). The seam records each bound
 *   parameter list, so the gate judges what MariaDB would have been asked.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { relationIdsOf, resolveRelations } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0];

const TERMS = [
	{ section_id: 1, lang: 'lg-eng', term_id: 'es1_23', term: 'Valencia' },
	{ section_id: 2, lang: 'lg-eng', term_id: 'es1_24', term: 'Alicante' },
	// A numeric-looking term shared by two records: the non-unique leg (#9).
	{ section_id: 3, lang: 'lg-eng', term_id: 'es1_25', term: '1984' },
	{ section_id: 4, lang: 'lg-eng', term_id: 'es1_26', term: '1984' },
];
const OBJS = [
	{ section_id: 5, lang: 'lg-eng', title: 'five' },
	{ section_id: 7, lang: 'lg-eng', title: 'seven' },
];
const COLUMNS_OF: Record<string, string[]> = {
	terms: ['section_id', 'lang', 'term_id', 'term'],
	objs: ['section_id', 'lang', 'title'],
};

const bound: unknown[][] = [];

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return (COLUMNS_OF[String(params[0])] ?? []).map((name) => ({
			COLUMN_NAME: name,
			DATA_TYPE: 'varchar',
		}));
	}
	if (sql.includes('INFORMATION_SCHEMA.STATISTICS')) {
		if (params[0] !== 'terms') return [];
		return [
			{ INDEX_NAME: 'PRIMARY', COLUMN_NAME: 'section_id' },
			{ INDEX_NAME: 'PRIMARY', COLUMN_NAME: 'lang' },
			{ INDEX_NAME: 'uq_term', COLUMN_NAME: 'term_id' },
		];
	}
	const match = /FROM `(terms|objs)`(?: t JOIN \(SELECT .* FROM `\1`)? WHERE `(\w+)` IN/.exec(sql);
	if (match === null) return [];
	bound.push(params);
	const rows: Record<string, unknown>[] = match[1] === 'terms' ? TERMS : OBJS;
	const column = match[2] as string;
	// MariaDB compares by the column's type: a text column never equals a NaN/number bind.
	const hits = rows.filter((row) =>
		params.some((param) => typeof param === typeof row[column] && param === row[column]),
	);
	const last = new Map<unknown, number>();
	for (const row of hits)
		last.set(row[column], Math.max(last.get(row[column]) ?? 0, Number(row.section_id)));
	if (sql.includes(' AS matches,')) {
		// The tally: one aggregate row per matched value.
		return [...last].map(([value, kept]) => ({
			match_value: value,
			matches: hits.filter((row) => row[column] === value).length,
			kept_section_id: kept,
		})) as DbRow[];
	}
	if (sql.includes(' t JOIN ('))
		return hits.filter((row) => last.get(row[column]) === row.section_id) as DbRow[];
	return hits as DbRow[];
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => {
	bound.length = 0;
	invalidateSchemaCache();
});

function titles(cell: unknown, key: string): unknown[] {
	return (cell as Record<string, unknown>[]).map((row) => row[key]);
}

describe('relation ids are typed by their match column', () => {
	test('a textual key (table.column) resolves: bare and {section_id} entries, bound as strings', async () => {
		const rows = [
			{ section_id: 1, place: JSON.stringify(['es1_23', 'es1_24']) },
			{ section_id: 2, place: [{ section_id: 'es1_24' }] },
		];
		const out = await resolveRelations(DB, rows, '{"place":"terms.term_id"}', []);
		expect(titles(out[0]?.place, 'term')).toEqual(['Valencia', 'Alicante']);
		expect(titles(out[1]?.place, 'term')).toEqual(['Alicante']);
		expect(bound).toEqual([['es1_23', 'es1_24']]); // one read for the column across rows (TODO-107)
	});

	test('a section_id relation binds integers only — never NaN, never a non-numeric string', async () => {
		const rows = [
			{ section_id: 1, rel: JSON.stringify(['5', 7, 'x', null, 7.5, { section_id: '7' }]) },
		];
		const out = await resolveRelations(DB, rows, '{"rel":"objs"}', []);
		expect(titles(out[0]?.rel, 'title')).toEqual(['five', 'seven']);
		expect(bound).toEqual([[5, 7]]);
	});

	test('a cell with no integer id is not a relation: kept as is, no statement', async () => {
		const cell = JSON.stringify(['x', 'es1_23']);
		const out = await resolveRelations(DB, [{ section_id: 1, rel: cell }], '{"rel":"objs"}', []);
		expect(out[0]?.rel).toBe(cell);
		expect(bound).toEqual([]);
	});

	test('a link (auto) with a non-integer section_id is not a link: kept, no NaN bound', async () => {
		const bad = JSON.stringify({ table: 'objs', section_id: 'abc' });
		const good = JSON.stringify({ table: 'objs', section_id: '7' });
		const out = await resolveRelations(
			DB,
			[
				{ section_id: 1, link: bad },
				{ section_id: 2, link: good },
			],
			'{"link":"auto"}',
			[],
		);
		expect(out[0]?.link).toBe(bad);
		expect(titles(out[1]?.link, 'title')).toEqual(['seven']);
		expect(bound).toEqual([[7]]);
	});

	test('a non-unique textual column is not refused: a NUMERIC-looking id binds as a string, meets its text rows, the last wins (owner ruling 2026-12-06, review #9)', async () => {
		const notices: { matches: number; kept_section_id: number }[] = [];
		const out = await resolveRelations(
			DB,
			[{ section_id: 1, place: '[1984]' }],
			'{"place":"terms.term"}',
			notices as never,
		);
		// Bound as a number, the typed seam would match no text row: nothing resolved, no notice.
		expect(titles(out[0]?.place, 'term_id')).toEqual(['es1_26']);
		expect(notices.map((n) => [n.matches, n.kept_section_id])).toEqual([[2, 4]]);
		expect(bound).toEqual([['1984'], ['1984']]);
	});

	test('text keys meet rows by the collation: case/accent/trailing-space variants resolve (TODO-107)', async () => {
		const fold = (v: unknown) =>
			String(v).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trimEnd();
		const rows = [{ section_id: 3, lang: 'lg-eng', term_id: 'Café_1', term: 'Café' }];
		__setTestDbExecute(async (_db, sql, params) => {
			if (!/FROM `terms` WHERE/.test(sql)) return seam(_db, sql, params);
			bound.push(params);
			return rows.filter((row) => params.some((p) => fold(p) === fold(row.term_id))) as DbRow[];
		});
		try {
			const out = await resolveRelations(
				DB,
				[
					{ section_id: 1, place: '["cafe_1","CAFÉ_1 "]' },
					{ section_id: 2, place: '["Café_1"]' },
				],
				'{"place":"terms.term_id"}',
				[],
			);
			expect(titles(out[0]?.place, 'term')).toEqual(['Café']); // one row, once per cell
			expect(titles(out[1]?.place, 'term')).toEqual(['Café']);
			expect(bound).toEqual([['cafe_1', 'CAFÉ_1 ', 'Café_1']]);
		} finally {
			__setTestDbExecute(seam);
		}
	});

	test('a binary-collation key keeps ids that differ only by case apart (TODO-107)', async () => {
		TERMS.push(
			{ section_id: 8, lang: 'lg-eng', term_id: 'abc', term: 'lower' },
			{ section_id: 9, lang: 'lg-eng', term_id: 'ABC', term: 'upper' },
		);
		try {
			const out = await resolveRelations(
				DB,
				[
					{ section_id: 1, place: '["abc"]' },
					{ section_id: 2, place: '["ABC"]' },
				],
				'{"place":"terms.term_id"}',
				[],
			);
			expect(titles(out[0]?.place, 'term')).toEqual(['lower']);
			expect(titles(out[1]?.place, 'term')).toEqual(['upper']);
		} finally {
			TERMS.splice(2);
		}
	});

	test('relationIdsOf: the typing rule itself', () => {
		expect(
			relationIdsOf(['1', 2, '0x3', '', 4.2, -1, null, { section_id: 9 }], 'section_id'),
		).toEqual([1, 2, -1, 9]);
		expect(relationIdsOf(['es1_1', 3, '', null, {}, { section_id: 'a' }], 'term_id')).toEqual([
			'es1_1',
			'3',
			'a',
		]);
	});
});
